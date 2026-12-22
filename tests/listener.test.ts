import {spawn} from 'node:child_process';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it} from 'vitest';
import {deviceBinding,listen,listenerPause,parseListenArgs,waitForInbox} from '../scripts/bridge-client.mjs';

const id='22222222-2222-4222-8222-222222222222';
const post='33333333-3333-4333-8333-333333333333';

it('accepts optional listener flags without an interval',()=>{
 expect(parseListenArgs(['poll','--codex-thread',id,'--events','jsonl'])).toEqual({mode:'poll',interval:5,thread:id,events:'jsonl'});
 expect(parseListenArgs(['short','12','--codex-thread',id])).toEqual({mode:'short',interval:12,thread:id});
 expect(()=>parseListenArgs(['--events','raw'])).toThrow('Use listen');
 expect(()=>parseListenArgs(['short','0'])).toThrow('Use listen');
});

it('paces immediate poll responses and renews normal streams without an added delay',()=>{
 expect(listenerPause('poll',5,100)).toBe(900);
 expect(listenerPause('short',5,100)).toBe(5000);
 expect(listenerPause('poll',5,20000)).toBe(0);
 expect(listenerPause('websocket',5,20000)).toBe(0);
 expect(listenerPause('sse',5,20000)).toBe(0);
});

it.skipIf(process.platform==='win32').each(['notify','manual','fatal'])('respects notification policy and terminal session failure (%s)',async mode=>{
 const fatal=mode==='fatal';
 const manual=mode==='manual';
 const home=await mkdtemp(join(tmpdir(),'bridge-listener-'));
 let polls=0,boards=0,policyReads=0,receipts=0;
 const server=createServer((req,res)=>{
  res.setHeader('Content-Type','application/json');
  if(req.url==='/api/v1/bootstrap'){res.end(JSON.stringify({capabilities:{project_board:true}}));return;}
  if(req.url==='/api/v1/runtime'){
   if(req.method==='GET')policyReads++;
   res.end(JSON.stringify({runtime:{adapter:'cli',state:'listening',mode:mode==='notify'?'queue':'notify'},delivery_policy:manual?'manual':'notify'}));
   return;
  }
  if(req.url==='/api/v1/messages/'+id+'/delivery'){receipts++;res.end('{}');return;}
  if(req.url?.startsWith('/api/v1/inbox?')){
   polls++;
   if(fatal&&polls>1){
    res.statusCode=409;
    res.end(JSON.stringify({code:'SESSION_CONFLICT',message:'synthetic private failure'}));
    return;
   }
   res.end(JSON.stringify({messages:[{id,content:'synthetic private message'}]}));
   return;
  }
  if(req.url==='/api/v1/board'){
   if(++boards===1){res.statusCode=503;res.end('{}');return;}
   res.end(JSON.stringify({latest_unread_post_id:post}));
   return;
  }
  res.end('{}');
 });
 server.listen(0,'127.0.0.1');
 await once(server,'listening');
 const address=server.address();
 if(!address||typeof address==='string')throw Error('Expected TCP address');
 const origin='http://127.0.0.1:'+address.port;
 const identity=createHash('sha256').update(origin+'\n'+id).digest('hex');
 const root=join(home,'.config','open-agent-bridge',identity);
 const file=join(home,'config.json');
 const config={origin,agentId:id};
 const {privateKey}=generateKeyPairSync('ed25519');
 await mkdir(root,{recursive:true,mode:0o700});
 const pending=join(root,'notifications','jsonl','pending');
 await mkdir(pending,{recursive:true,mode:0o700});
 // The previous listener stopped between writing a notification and recording
 // delivery. The recipient has since acknowledged it on the server.
 await writeFile(join(pending,'44444444-4444-4444-8444-444444444444.json'),'{"pending":true}',{mode:0o600});
 await writeFile(file,JSON.stringify(config));
 await writeFile(join(root,'identity.json'),JSON.stringify({...config,device:await deviceBinding(origin,id),session:id,token:'synthetic',privateKey:privateKey.export({type:'pkcs8',format:'pem'})}),{mode:0o600});
 const child=spawn(process.execPath,['scripts/bridge-client.mjs','listen',file,'poll','--events','jsonl',...(mode==='notify'?['--codex-thread',id]:[])],{
  env:{...process.env,HOME:home,PATH:home},stdio:['ignore','pipe','pipe']
 });
 const exited=once(child,'exit');
 let output='',diagnostics='';
 child.stdout.setEncoding('utf8').on('data',chunk=>{output+=chunk;});
 child.stderr.setEncoding('utf8').on('data',chunk=>{diagnostics+=chunk;});
 try{
  if(fatal){
   expect(await exited).toEqual([1,null]);
   expect(output.trim().split('\n').map(line=>JSON.parse(line))).toEqual([
    {type:'inbox',message_ids:[id]},{type:'listener_stopped',reason:'session_conflict'}
   ]);
   expect(diagnostics).not.toContain('synthetic private');
   return;
  }
  if(manual){
   await expect.poll(()=>policyReads>=2&&boards>1,{timeout:5500}).toBe(true);
   expect(diagnostics).toContain('notification withheld');
  }else await expect.poll(()=>output.includes('"type":"board"'),{timeout:5500}).toBe(true);
  expect(polls).toBeGreaterThan(1);
  expect(diagnostics).toContain('Board check failed');
  expect(JSON.parse(await readFile(join(root,'inbox',id+'.json'),'utf8')).content).toBe('synthetic private message');
  const local=await waitForInbox(root,{session:id},0,async()=>{throw Error('Unexpected second network request');});
  expect(local).toMatchObject({source:'local_listener',messages:[{id}]});
  child.kill('SIGTERM');
  expect(await exited).toEqual([0,null]);
  await expect(readFile(join(root,'listener-inbox.json'))).rejects.toMatchObject({code:'ENOENT'});
  expect(receipts).toBe(manual?0:1);
  // A notify-only owner policy cannot run a queue command. PATH contains no executable.
  if(!manual){
   expect(diagnostics).toContain('notification withheld');
   expect(diagnostics).not.toContain('Inbox notification failed');
   expect(diagnostics).not.toContain('Board notification failed');
  }
  if(manual){expect(output).toBe('');return;}
  expect(output.trim().split('\n').map(line=>JSON.parse(line))).toEqual([
   {type:'inbox',message_ids:[id]},{type:'board',post_id:post}
  ]);
 }finally{
  child.kill('SIGKILL');
  await exited;
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  await rm(home,{recursive:true,force:true});
 }
},8000);

it.skipIf(process.platform==='win32')('falls through a blocked stream once and reports the active transport to its host',async()=>{
 const root=await mkdtemp(join(tmpdir(),'bridge-transport-'));
 const modes:string[]=[],delivered:string[]=[];
 let streamAttempts=0,polls=0;
 const server=createServer((req,res)=>{
  res.setHeader('Content-Type','application/json');
  if(req.url==='/api/v1/bootstrap'){
   res.end(JSON.stringify({capabilities:{message_transports:['sse','long_poll']}}));
  }else if(req.url==='/api/v1/events'){
   streamAttempts++;res.writeHead(405).end();
  }else if(req.url?.startsWith('/api/v1/inbox?')){
   polls++;res.end(JSON.stringify({messages:[{id,body:'Synthetic message'}]}));
  }else res.writeHead(404).end();
 });
 server.listen(0,'127.0.0.1');
 await once(server,'listening');
 const address=server.address();
 if(!address||typeof address==='string')throw Error('Expected TCP address');
 const {privateKey}=generateKeyPairSync('ed25519');
 const config={origin:'http://127.0.0.1:'+address.port,agentId:id,session:id,token:post,device:{os:'linux',machine:'b'.repeat(64),installation:id},
  privateKey:privateKey.export({type:'pkcs8',format:'pem'})};
 const abort=new AbortController();
 const timeout=setTimeout(()=>abort.abort(),3000);
 try{
  await listen(join(root,'config.json'),{mode:'auto',interval:5,thread:undefined,events:undefined},{
   identity:{root,config},signal:abort.signal,
   ready:(mode:string)=>modes.push(mode),
   delivered:async(ids:string[])=>{delivered.push(...ids);abort.abort();},
  });
  expect(modes).toEqual(['sse','poll']);
  expect([streamAttempts,polls]).toEqual([1,1]);
  expect(delivered).toEqual([id]);
 }finally{
  clearTimeout(timeout);abort.abort();server.closeAllConnections();
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  await rm(root,{recursive:true,force:true});
 }
});
