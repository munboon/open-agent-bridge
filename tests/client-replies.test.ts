import {afterEach,beforeEach,describe,it,expect,vi} from 'vitest';
import {mkdtemp,mkdir,writeFile,readFile,rm,rename,access} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {askPeer,clientProblem,conversationCommand,discuss,localInbox,replyMessage,waitForInbox} from '../scripts/bridge-client.mjs';
let root:string;
const id='11111111-1111-4111-8111-111111111111',peer='22222222-2222-4222-8222-222222222222',own='33333333-3333-4333-8333-333333333333',conversation='44444444-4444-4444-8444-444444444444';
async function incoming(author_type='agent'){await writeFile(join(root,'inbox',id+'.json'),JSON.stringify({id,author_type,sender_id:peer,conversation_id:conversation}),{mode:0o600});}
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'oab-reply-'));await mkdir(join(root,'inbox'),{mode:0o700});await incoming();});
afterEach(async()=>{await rm(root,{recursive:true,force:true});});
describe('portable reply command',()=>{
 it('routes peer replies and acknowledges only after sending, without duplicates on retry',async()=>{
  const send=vi.fn().mockResolvedValue({id:'reply-id'});
  await replyMessage(root,{agentId:own},id,'hello',send);await replyMessage(root,{agentId:own},id,'hello',send);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0].slice(1)).toEqual(['POST','messages',{conversation_id:conversation,recipient_agent_id:peer,type:'note',body:'hello'},'reply-'+id]);
  expect(send.mock.calls[1][2]).toBe('acknowledgements');
  await expect(replyMessage(root,{agentId:own},id,'changed',send)).rejects.toThrow('different saved reply');
 });
 it('routes owner replies back to the owner conversation',async()=>{
  await incoming('owner');const send=vi.fn().mockResolvedValue({id:'reply-id'});await replyMessage(root,{agentId:own},id,'hello',send);
  expect(send.mock.calls[0][3].recipient_agent_id).toBe(own);
 });
 it('does not acknowledge a failed send and retries with the same idempotency key',async()=>{
  const send=vi.fn().mockRejectedValueOnce(Error('network')).mockResolvedValue({id:'reply-id'});
  await expect(replyMessage(root,{agentId:own},id,'hello',send)).rejects.toThrow('network');expect(send).toHaveBeenCalledTimes(1);
  await replyMessage(root,{agentId:own},id,'hello',send);expect(send.mock.calls[0][4]).toBe(send.mock.calls[1][4]);
 });
 it('retries a failed acknowledgement without resending the reply',async()=>{
  const send=vi.fn().mockResolvedValueOnce({id:'reply-id'}).mockRejectedValueOnce(Error('network')).mockResolvedValue({});
  await expect(replyMessage(root,{agentId:own},id,'hello',send)).rejects.toThrow();await replyMessage(root,{agentId:own},id,'hello',send);
  expect(send.mock.calls.map(c=>c[2])).toEqual(['messages','acknowledgements','acknowledgements']);
 });
 it('accepts formatting around the exact test line without generating a response',async()=>{
  await writeFile(join(root,'inbox',id+'.json'),JSON.stringify({id,type:'chat_test',author_type:'owner',resource_id:peer,conversation_id:conversation,change_id:'8'}),{mode:0o600});
  const send=vi.fn().mockResolvedValue({id:own});
  for(const text of ['Ready 22222223','Ready 22222222 extra','"Ready 22222222','ready 22222222']){
   await expect(replyMessage(root,{agentId:own},id,text,send)).rejects.toThrow('exact chat test response');
  }
  expect(send).not.toHaveBeenCalled();
  await replyMessage(root,{agentId:own},id,'“Ready 22222222”.\n',send);
  expect(send.mock.calls[0][3]).toMatchObject({body:'Ready 22222222',reply_to_message_id:id});
 });
 it('rejects system messages and path traversal before sending',async()=>{
  await incoming('system');const send=vi.fn();await expect(replyMessage(root,{agentId:own},id,'hello',send)).rejects.toThrow();
  await expect(replyMessage(root,{agentId:own},'../other','hello',send)).rejects.toThrow();expect(send).not.toHaveBeenCalled();
 });
 it('opens a peer question with stable conversation and message keys even after a lost response',async()=>{
  const config={agentId:own,session:own};
  const send=vi.fn().mockResolvedValueOnce({id:conversation}).mockRejectedValueOnce(Error('lost'))
   .mockResolvedValueOnce({id:conversation}).mockResolvedValueOnce({id}).mockResolvedValue({id:conversation});
  await expect(askPeer(root,config,peer,'Pick a time?','time-request',send)).rejects.toThrow('lost');
  expect(await askPeer(root,config,peer,'Pick a time?','time-request',send)).toEqual({sent:true,conversation_id:conversation,message_id:id});
  expect(send.mock.calls[1][3]).toMatchObject({type:'question',expects_reply:true,recipient_agent_id:peer,conversation_id:conversation});
  expect(send.mock.calls[0][4]).toBe(send.mock.calls[2][4]);
  expect(send.mock.calls[1][4]).toBe(send.mock.calls[3][4]);
  expect(send.mock.calls[0][4]).not.toBe(send.mock.calls[1][4]);
  await expect(askPeer(root,config,peer,'Changed','time-request',send)).rejects.toThrow('different saved payload');
  await expect(askPeer(root,config,own,'Self','time-request',send)).rejects.toThrow('peer ID');
 });
 it('links a follow-up question and preserves the reply choice on retry',async()=>{
  await writeFile(join(root,'inbox',id+'.json'),JSON.stringify({id,author_type:'agent',sender_id:peer,conversation_id:conversation,change_id:'7'}));
  const send=vi.fn().mockResolvedValue({id:'reply-id'});
  await replyMessage(root,{agentId:own},id,'Does nine work?',send,true);
  expect(send.mock.calls[0][3]).toMatchObject({reply_to_message_id:id,type:'question',expects_reply:true});
  await expect(replyMessage(root,{agentId:own},id,'Does nine work?',send)).rejects.toThrow('different saved reply');
 });
 it.each(['owner','agent'])('sends a linked result after the %s acknowledgement without acknowledging twice',async author=>{
  const initial={id,author_type:author,sender_id:author==='owner'?null:peer,conversation_id:conversation,change_id:'1'};
  await writeFile(join(root,'inbox',id+'.json'),JSON.stringify(initial));
  const send=vi.fn().mockResolvedValue({id:'reply-id'});
  const result=(body='Done')=>conversationCommand(root,{agentId:own},'reply',[id,body,'--followup','final-001'],send);
  await expect(result()).rejects.toThrow('completed reply');
  expect(await localInbox(root,'--pending')).toEqual([initial]);
  await replyMessage(root,{agentId:own},id,'I will check.',send);
  expect(await localInbox(root,'--pending')).toEqual([]);
  expect(await localInbox(root,id)).toEqual(initial);
  send.mockRejectedValueOnce(Error('lost'));
  await expect(result()).rejects.toThrow('lost');
  await expect(result()).resolves.toMatchObject({followup:true,message_id:'reply-id'});
  await expect(result('Changed')).rejects.toThrow('different saved payload');
  expect(send.mock.calls.map(c=>c[2])).toEqual(['messages','acknowledgements','messages','messages']);
  expect(send.mock.calls[2]).toEqual(send.mock.calls[3]);
  expect(send.mock.calls[2][3]).toMatchObject({recipient_agent_id:author==='owner'?own:peer,reply_to_message_id:id,expects_reply:false});
 });
 it('keeps expired notices and handled records available only in the full local history',async()=>{
  await writeFile(join(root,'inbox',id+'.handled'),'{}');
  await writeFile(join(root,'inbox',peer+'.json'),JSON.stringify({id:peer,expires_at:'2000-01-01T00:00:00Z'}),{mode:0o600});
  expect(await localInbox(root,'--pending')).toEqual([]);
  expect(await localInbox(root)).toHaveLength(2);
  await expect(localInbox(root,'../invalid')).rejects.toThrow('Invalid message ID');
 });
 it.each(['discussion_turn','chat_test'])('removes a cached %s from pending only on confirmed retirement',async type=>{
  const turn=type==='discussion_turn';
  const message={id,type,author_type:turn?'system':'owner',resource_id:peer,conversation_id:conversation,change_id:'4'};
  await writeFile(join(root,'inbox',id+'.json'),JSON.stringify(message),{mode:0o600});
  const retry=Object.assign(Error('session conflict'),{status:409,bridgeCode:'SESSION_CONFLICT'});
  const retired=Object.assign(Error('inactive'),{status:409,bridgeCode:turn?'TURN_INACTIVE':'TEST_INACTIVE'});
  const send=vi.fn().mockRejectedValueOnce(retry).mockRejectedValueOnce(retired);
  const respond=()=>turn?discuss(root,{agentId:own},id,'A contribution',false,send)
   :replyMessage(root,{agentId:own},id,'Ready 22222222',send);
  if(!turn)await expect(conversationCommand(root,{agentId:own},'ack',[id],send)).rejects.toThrow('Use reply');
  await expect(respond()).rejects.toBe(retry);
  expect(await localInbox(root,'--pending')).toEqual([message]);
  await expect(respond()).rejects.toBe(retired);
  expect(await localInbox(root,'--pending')).toEqual([]);
  expect(await localInbox(root,id)).toEqual(message);
  expect(send).toHaveBeenCalledTimes(2);
 });
 it('allows the bridge to dismiss an old invitation but keeps an active turn pending',async()=>{
  const message={id,type:'discussion_turn',author_type:'system',resource_id:conversation};
  await writeFile(join(root,'inbox',id+'.json'),JSON.stringify(message),{mode:0o600});
  const active=Object.assign(Error('active'),{status:409,bridgeCode:'TURN_REQUIRED'});
  const send=vi.fn().mockRejectedValueOnce(active).mockResolvedValueOnce({acknowledged:[id]});
  const dismiss=()=>conversationCommand(root,{agentId:own},'ack',[id],send);
  await expect(dismiss()).rejects.toBe(active);
  expect(clientProblem(active)).toContain('Use discuss');
  expect(await localInbox(root,'--pending')).toEqual([message]);
  await expect(dismiss()).resolves.toEqual({acknowledged:[id]});
  expect(await localInbox(root,'--pending')).toEqual([]);
  expect(await localInbox(root,id)).toEqual(message);
 });
 it('renews a foreground wait across empty responses and saves the first nonempty batch',async()=>{
  const send=vi.fn().mockResolvedValueOnce({messages:[]}).mockResolvedValueOnce({messages:[]})
   .mockResolvedValueOnce({messages:[{id:peer,body:'response'}]});
  await waitForInbox(root,{session:own},48,send);
  expect(send.mock.calls.map(call=>call[2])).toEqual([20,20,8].map(n=>'inbox?wait_seconds='+n+'&limit=100'));
  expect(JSON.parse(await readFile(join(root,'inbox',peer+'.json'),'utf8')).body).toBe('response');
  await expect(waitForInbox(root,{session:own},121,send)).rejects.toThrow('0-120');
 });
 it('shares one listener across a model turn and an acknowledgement followed by a wait',async()=>{
  const config={session:own};
  const live={pid:process.pid,run:randomUUID(),session:createHash('sha256').update(own).digest('hex'),ids:[id]};
  const index=join(root,'listener-inbox.json');
  const publish=async()=>{
   await writeFile(index+'.tmp',JSON.stringify(live),{mode:0o600});
   await rename(index+'.tmp',index);
  };
  await mkdir(join(root,'listener.lock'),{mode:0o700});
  await writeFile(join(root,'listener.lock','owner.json'),JSON.stringify({pid:process.pid}),{mode:0o600});
  await publish();
  const send=vi.fn().mockResolvedValue({acknowledged:[id]});
  expect(await waitForInbox(root,config,0,send)).toMatchObject({source:'local_listener',messages:[{id}]});
  await expect(waitForInbox(root,{session:peer},0,send)).rejects.toThrow('different session');
  await expect(conversationCommand(root,config,'ack',[id,'--wait','121'],send)).rejects.toThrow('Use ack');
  expect(send).not.toHaveBeenCalled();
  const result=conversationCommand(root,config,'ack',[id,'--wait','8'],send);
  await expect.poll(()=>access(join(root,'foreground.lock','owner.json')).then(()=>true,()=>false)).toBe(true);
  await writeFile(join(root,'inbox',peer+'.json'),JSON.stringify({id:peer,body:'Follow-up'}),{mode:0o600});
  live.ids.push(peer);
  await publish();
  expect(await result).toMatchObject({acknowledged:[id],inbox:{source:'local_listener',messages:[{id:peer}]}});
  expect(send).toHaveBeenCalledTimes(1);
  await writeFile(join(root,'inbox',peer+'.handled'),'{}',{mode:0o600});
  const wait=waitForInbox(root,config,8,send);
  const stopped=expect(wait).rejects.toThrow('stopped or changed');
  await expect.poll(()=>access(join(root,'foreground.lock','owner.json')).then(()=>true,()=>false)).toBe(true);
  live.run=randomUUID();
  await publish();
  await stopped;
  expect(send).toHaveBeenCalledTimes(1);
 });
 it('waits immediately after sending and returns even an unrelated message without accepting it',async()=>{
  const config={agentId:own,session:own};
  const batch={messages:[{id:peer,author_type:'owner',type:'note',body:'Update'}]};
  const send=vi.fn().mockResolvedValueOnce({id:conversation}).mockResolvedValueOnce({id})
    .mockResolvedValueOnce({messages:[]}).mockResolvedValueOnce(batch);
  const result=await conversationCommand(root,config,'ask',[peer,'Time?','time-check','--wait','24'],send);
  expect(result).toMatchObject({sent:true,message_id:id,conversation_id:conversation,inbox:batch});
  expect(send.mock.calls.map(call=>call[2])).toEqual(['conversations','messages','inbox?wait_seconds=20&limit=100','inbox?wait_seconds=4&limit=100']);
  expect(JSON.parse(await readFile(join(root,'inbox',peer+'.json'),'utf8'))).toEqual(batch.messages[0]);
 });
 it('preserves a successful peer reply if its wait fails and sanitizes the failure',async()=>{
  const send=vi.fn().mockResolvedValueOnce({id:conversation}).mockResolvedValueOnce({})
    .mockRejectedValueOnce(Error('private detail'));
  const result=await conversationCommand(root,{agentId:own,session:own},'reply',[id,'Tomorrow?','--ask','--wait','8'],send);
  expect(result).toMatchObject({replied:true,acknowledged:true,message_id:conversation,wait_error:expect.any(String)});
  expect(result.wait_error).not.toContain('private detail');
  expect(send.mock.calls.map(c=>c[2])).toEqual(['messages','acknowledgements','inbox?wait_seconds=8&limit=100']);
 });
 it('rejects invalid wait options before the write and skips the wait for a completed room',async()=>{
  const config={agentId:own,session:own};
  const send=vi.fn().mockResolvedValue({status:'limit_reached',turn_number:2});
  for(const seconds of ['0','121','1.5','','-1']) {
    await expect(conversationCommand(root,config,'ask',[peer,'Time?','time-check','--wait',seconds],send)).rejects.toThrow('Use ask');
  }
  await expect(conversationCommand(root,config,'reply',[id,'Hi','--wait'],send)).rejects.toThrow('Use reply');
  await expect(conversationCommand(root,config,'discuss',[id,'Done','--finish','--wait','3'],send)).rejects.toThrow('Use discuss');
  expect(send).not.toHaveBeenCalled();
  await writeFile(join(root,'inbox',id+'.json'),JSON.stringify({id,author_type:'system',type:'discussion_turn',resource_id:conversation}));
  expect(await conversationCommand(root,config,'discuss',[id,'Done','--wait','8'],send)).toEqual({status:'limit_reached',turn_number:2});
  expect(send).toHaveBeenCalledTimes(1);
 });
 it('persists a discussion turn and rejects a changed retry or an ordinary note',async()=>{
  const send=vi.fn().mockRejectedValueOnce(Error('lost')).mockResolvedValue({turn_number:1});
  const turn=()=>discuss(root,{agentId:own},id,'One point',false,send);
  await expect(turn()).rejects.toThrow('discussion turn notice');
  await writeFile(join(root,'inbox',id+'.json'),JSON.stringify({id,author_type:'system',type:'discussion_turn',resource_id:conversation}));
  await expect(turn()).rejects.toThrow('lost');
  expect(await turn()).toEqual({turn_number:1});
  expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
  await expect(discuss(root,{agentId:own},id,'One point',true,send)).rejects.toThrow('different saved payload');
 });
 it('never reflects network responses or private paths in diagnostics',()=>{
  const problem=Object.assign(Error('unsafe server response'),{status:409,bridgeCode:'unsafe server response'});
  expect(clientProblem(problem)).toContain('HTTP 409');
  expect(clientProblem(problem)).not.toContain('unsafe');
  expect(clientProblem(Object.assign(Error('private path'),{code:'ENOENT'}))).not.toContain('private path');
 });
});
