// Copyright (c) 2026 Mun Boon
// SPDX-License-Identifier: Apache-2.0
// Run manually from an MCP host. No arbitrary HTTP, command or file tools.
import {createHash} from 'node:crypto';
import {lstat,readFile,unlink,realpath} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {once} from 'node:events';
import {
  activeInbox,acknowledgeStored,discuss,recordedMutation,replyMessage,clientProblem,connectSession,download,enroll,listen,loadIdentity,privateDirectory,request,storeMessages,upload,
} from './bridge-client.mjs';
import {runCentralStdio} from './central-mcp.mjs';
import {createEventWorker,createWebhookAdapter} from './bridge-events.mjs';
import {createT3Adapter} from './bridge-t3.mjs';
import {startMcpHttp} from './mcp-http.mjs';
import {createMcpSession,runStdio} from './mcp-protocol.mjs';
import {createBridgeTools,eventUris,toolGroups} from './mcp-tools.mjs';

const usage='Use node bridge-mcp.mjs central <config> [--enrollment-file <file>], stdio <config> [--enrollment-file <file>] or http <config> --http-config <file>. For a single tool, pipe JSON to call <config> <tool>. Options: --tools chat,tasks,discussions,board,activity,files  --files <private-exchange-folder>  --t3 <private-config> [--steer]  --webhook <private-config>  --manual';
const setup=publicMessage=>Object.assign(new Error(publicMessage),{code:'MCP_SETUP_REQUIRED',publicMessage});
const sha=value=>createHash('sha256').update(value).digest('hex');

export function parseMcpArgs([transport,file,...args]){
  if(!['central','stdio','http','call'].includes(transport)||!file||file.startsWith('--'))throw setup(usage);
  const tool=transport==='call'?args.shift():undefined;
  if(transport==='call'&&(!/^[a-z_]{1,64}$/.test(tool??'')||['register_agent','subscribe_events'].includes(tool)))
    throw setup('Use call <config> <tool> for a single foreground tool. Registration and subscriptions require stdio.');
  const flags=new Map();
  while(args.length){
    const name=args.shift();
    if(flags.has(name))throw setup(usage);
    if(['--manual','--steer'].includes(name)){flags.set(name,true);continue;}
    if(!['--http-config','--enrollment-file','--tools','--files','--t3','--webhook'].includes(name)
       ||!args[0]||args[0].startsWith('--'))throw setup(usage);
    flags.set(name,args.shift());
  }
  const groups=flags.get('--tools')?.split(',')??toolGroups;
  if((transport==='central'&&[...flags.keys()].some(key=>key!=='--enrollment-file'))||
    (tool&&[...flags.keys()].some(key=>!['--tools','--files'].includes(key)))||
    groups.some(group=>!toolGroups.includes(group))||groups.length!==new Set(groups).size ||
    (transport==='http')!==flags.has('--http-config')|| (transport==='http'&&flags.has('--enrollment-file'))||
    (flags.has('--steer')&&!flags.has('--t3'))||
    ['--t3','--webhook','--manual'].filter(name=>flags.has(name)).length>1)throw setup(usage);
  return {transport,tool,file:resolve(file),groups,http:flags.get('--http-config'),enrollment:flags.get('--enrollment-file'),
    exchange:flags.get('--files'),t3:flags.get('--t3'),steer:!!flags.get('--steer'),webhook:flags.get('--webhook'),manual:!!flags.get('--manual')};
}

// The operator chooses a dedicated exchange folder. Model arguments never
// select a folder, a destination name, an executable, or an encryption key.
async function exchangeFiles(folder,file){
  const root=resolve(folder);
  const outbox=join(root,'outbox'),incoming=join(root,'received');
  for(const dir of [root,outbox,incoming])await privateDirectory(dir);
  return {
    async send(conversation,name,sensitivity,key){
      if(!/^[a-z0-9][a-z0-9._ -]{0,127}$/i.test(name)||/[. ]$/.test(name)||/^(?:aux|con|nul|prn|com\d|lpt\d)(?:\.|$)/i.test(name))
        throw setup('Use a single regular filename from the private outbox.');
      const source=join(outbox,name);
      const stat=await lstat(source);
      if(!stat.isFile()||stat.nlink!==1||await realpath(source)!==source)throw setup('Use a regular file without links in the private outbox.');
      return upload(file,conversation,source,sensitivity,key);
    },
    async receive(packageId){
      const target=join(incoming,packageId);
      if(await realpath(incoming)!==incoming)throw setup('Check the private receiving directory.');
      const {verified,package_id}=await download(file,packageId,target);
      return {verified,package_id,staged_as:package_id};
    },
  };
}

export async function createBridgeRuntime(options,notify=()=>false){
  const {file,groups=toolGroups}=options;
  // Hosts often reuse an identical command on restart. After the one-time
  // file has been consumed, only the signed identity for this config may open.
  const enrollment=options.enrollment?await lstat(options.enrollment).catch(error=>{
    if(error.code==='ENOENT')return null;
    throw setup('Check access to the enrollment file.');
  }):null;
  if(enrollment&&(!enrollment.isFile()||enrollment.nlink!==1))
    throw setup('Supply a private enrollment file without links.');
  const abort=new AbortController();
  const {signal}=abort;
  if(options.tool){
    // A one-shot tool must not take over or downgrade a separate live listener.
    // Authenticate the saved session on the tool's own request and avoid an
    // extra connection challenge, key registration and bootstrap on each call.
    const files=options.exchange&&groups.includes('files')?await exchangeFiles(options.exchange,file):undefined;
    return {
      files,close:async()=>{},
      async connect(){return (await connectSession(file)).result;},
      async client(){
        const current=await loadIdentity(file);
        if(!current.config.session)throw setup('Run connect with this identity first.');
        return current;
      },
      async subscribe(){throw setup('Subscriptions require a running MCP host.');},
    };
  }
  const adapter=options.t3?await createT3Adapter(options.t3):options.webhook?await createWebhookAdapter(options.webhook):null;
  const adapterName=options.t3?'t3':options.webhook?'webhook':'mcp';
  const requested=options.manual?'manual':options.t3?(options.steer?'steer':'queue'):'notify';
  const files=options.exchange&&groups.includes('files')?await exchangeFiles(options.exchange,file):undefined;
  let identity,opening,registration,registered=false,started,worker,listener,timer,stopping,stopped=false;
  let stream='inactive',lastReport,refreshing;
  const seen=new Set(),missed=new Set();
  let announcing=Promise.resolve();
  const active=async()=>{
    if(stopped||signal.aborted)throw setup('The listener stopped. Check access and start a new manual session.');
    if(!identity)throw setup('Call register_agent if needed, then connect before using bridge tools.');
    return identity;
  };
  async function register(){
    if(registered||identity||opening)throw setup('The identity is already registered. Call connect.');
    if(registration)return registration;
    registration=(async()=>{
      const expected=JSON.parse(await readFile(file,'utf8'));
      const before=await lstat(options.enrollment);
      if(before.dev!==enrollment.dev||before.ino!==enrollment.ino||before.nlink!==1)
        throw setup('The enrollment file changed. Check it and restart registration.');
      const result=await enroll(options.enrollment,expected);
      registered=true;
      // Only remove the exact file that the operator handed to this server.
      try{
        const after=await lstat(options.enrollment);
        if(!before.isFile()||before.nlink!==1||before.dev!==after.dev||before.ino!==after.ino)throw Error();
        await unlink(options.enrollment);
      }catch{return {...result,cleanup_required:true};}
      return {...result,cleanup_required:false};
    })();
    try{return await registration;}finally{registration=undefined;}
  }
  async function report(state='listening'){
    const {config}=identity;
    const body={adapter:adapterName,mode:requested,state};
    const timeout=state==='stopped'?AbortSignal.timeout(2500):signal;
    const result=await request(config,'POST','runtime',body,'',timeout);
    lastReport=result;
    return result;
  }
  async function refresh(){
    if(refreshing||signal.aborted||stopped)return;
    refreshing=report().catch(error=>{
      if([401,403,409,410].includes(error.status))stopListener();
    });
    try{await refreshing;}finally{refreshing=undefined;}
  }
  function stopListener(){
    if(stopped)return;
    stopped=true;
    clearInterval(timer);
    abort.abort();
    notify(eventUris.status);
  }
  async function policy(signal){
    const result=await request(identity.config,'GET','runtime',undefined,'',signal);
    const mode=result.delivery_policy;
    if(!result.runtime||result.runtime.state==='stopped'||result.runtime.adapter!==adapterName)return 'manual';
    const levels=['manual','notify','queue','steer'];
    return levels[Math.min(levels.indexOf(mode),levels.indexOf(requested),levels.indexOf(result.runtime.mode))]??'manual';
  }
  async function receipt({eventId,kind},result,signal){
    if(kind!=='inbox')return;
    try{
      await request(identity.config,'POST','messages/'+eventId+'/delivery',{state:result.state},'',signal);
    }catch(error){
      // A completed turn, changed permission, or an expired test must never
      // cause a second wake. Only transient receipt failures can be retried.
      if(![401,403,404,409,410,422].includes(error.status))throw error;
    }
  }
  async function deliver({kind,eventId,signal}){
    try{
      const mode=await policy(signal);
      if(mode==='manual'||(options.t3&&mode==='notify'))return {state:'blocked'};
      if(kind==='inbox'){
        const current=await request(identity.config,'GET','pending?message_id='+eventId+'&limit=1',undefined,'',signal);
        if(!current.messages.length)return {state:'blocked'};
      }else{
        const board=await request(identity.config,'GET','board',undefined,'',signal);
        if(board.latest_unread_post_id!==eventId)return {state:'blocked'};
      }
      return await adapter.notify({eventId,kind,mode,signal});
    }catch(error){
      return {state:[401,403,404,409,410].includes(error.status)?'blocked':'failed'};
    }
  }
  // Serialize catch-up and live delivery. A subscription arriving between
  // the policy check and the first notification cannot duplicate the hint.
  function announce(run){
    const queued=announcing.then(run);
    announcing=queued.catch(()=>{});
    return queued;
  }
  function onSubscribe(uri){
    if(!missed.has(uri)||signal.aborted)return;
    void announce(async()=>{
      if(signal.aborted||!missed.delete(uri))return;
      const {root,config}=await active();
      if(uri===eventUris.inbox){
        const batch=await request(config,'GET','pending?limit=100',undefined,'',signal);
        await storeMessages(root,batch.messages);
        await delivered(batch.messages.map(message=>message.id));
      }else if(uri===eventUris.board){
        const board=await request(config,'GET','board',undefined,'',signal);
        if(board.latest_unread_post_id)await delivered([],board.latest_unread_post_id);
      }
    }).catch(()=>{if(!signal.aborted)missed.add(uri);});
  }
  async function delivered(ids,boardId){
    const events=ids.filter(id=>!seen.has(id)).map(eventId=>({eventId,kind:'inbox'}));
    if(boardId&&groups.includes('board')&&!seen.has(boardId))events.push({eventId:boardId,kind:'board'});
    if(!events.length||signal.aborted)return;
    const mode=await policy(signal);
    if(mode==='manual')return;
    const notified=new Map();
    for(const event of events){
      if(signal.aborted)return;
      const {eventId,kind}=event;
      if(!notified.has(kind))notified.set(kind,!!notify(eventUris[kind]));
      if(worker&&(!options.t3||mode!=='notify')){
        if(!await worker.enqueue(event))continue;
      }else if(notified.get(kind)){
        await receipt(event,{state:'notified'},signal);
      }else{
        missed.add(eventUris[kind]);
        continue;
      }
      seen.add(eventId);
      if(seen.size>2048)seen.delete(seen.values().next().value);
    }
  }
  async function start(){
    if(await activeInbox(identity.root,identity.config)){
      stream='external';
      return;
    }
    if(options.manual){
      await report('stopped');
      return;
    }
    let ready,fail;
    const prepared=new Promise((ok,reject)=>{ready=ok;fail=reject;});
    const configured=(async()=>{
      await report();
      if(adapter){
        const {root,config}=identity;
        const scope=sha([config.origin,config.agentId,config.session,adapterName,adapter.scopeKey,requested].join('\n'));
        worker=createEventWorker({directory:join(root,'runtime-events'),scope,deliver,onResult:receipt,signal});
        await worker.ready;
      }
      timer=setInterval(refresh,25000);
      timer.unref();
    })();
    listener=listen(file,{mode:'auto',interval:5},{
      identity,signal,
      ready:mode=>{
        const changed=stream!=='inactive'&&stream!==mode;
        stream=mode;
        ready();
        if(changed)notify(eventUris.status);
      },
      delivered:async(ids,board)=>{await configured;await announce(()=>delivered(ids,board));},
    }).catch(error=>{
      fail(error);
      if(!signal.aborted)stopListener();
    });
    try{await Promise.all([configured,prepared]);}
    catch(error){stopListener();throw error;}
  }
  async function subscribe(){
    await active();
    started??=start();
    await started;
    const owns=stream!=='external'&&stream!=='inactive';
    const uris=owns?[eventUris.inbox,eventUris.status,...(groups.includes('board')?[eventUris.board]:[])]:[];
    return {listener:stream,mode:owns?requested:'manual',owner_policy:lastReport?.delivery_policy??null,
      resources:uris,host_subscription_required:owns,wake_requires_adapter:true};
  }
  async function open(){
    if(opening)return opening;
    opening=(async()=>{
      if(registration)await registration;
      if(!identity){
        if(enrollment&&!registered)throw setup('Call register_agent to claim the operator-provided enrollment file.');
        // Connect uses the saved signed session or requests a new one only
        // when no session exists. It cannot take over a different session.
        const session=await connectSession(file);
        identity=session.identity;
        return {...session.result,events:await subscribe()};
      }
      const {config}=await active();
      const info=await request(config,'GET','bootstrap',undefined,'',signal);
      return {connected:true,identity:info.identity,events:await subscribe()};
    })();
    try{return await opening;}finally{opening=undefined;}
  }
  async function close(){
    if(stopping)return stopping;
    stopping=(async()=>{
      const owns=stream!=='external'&&stream!=='inactive';
      stopListener();
      await Promise.allSettled([listener,refreshing,announcing,worker?.close()]);
      if(owns&&identity)await report('stopped').catch(()=>{});
      await adapter?.close?.();
    })();
    return stopping;
  }
  return {client:active,connect:open,register:enrollment?register:undefined,subscribe,onSubscribe,files,close};
}

async function foreground(options,serverOptions,signal){
  let args={};
  if(!process.stdin.isTTY){
    const parts=[];
    let bytes=0;
    for await(const part of process.stdin){
      bytes+=part.length;
      if(bytes>524288)throw setup('Supply one JSON object of at most 512 KiB on stdin.');
      parts.push(part);
    }
    try{
      const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)).trim();
      if(text)args=JSON.parse(text);
    }catch{throw setup('Supply valid UTF-8 JSON on stdin.');}
  }
  // Use the same validation, sanitization and output limits as an MCP host.
  const session=createMcpSession(serverOptions);
  signal.addEventListener('abort',session.close,{once:true});
  try{
    if(signal.aborted)return;
    const response=await session.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{
      name:options.tool,arguments:args,_meta:{
        'io.modelcontextprotocol/protocolVersion':'2026-07-28',
        'io.modelcontextprotocol/clientCapabilities':{},
      }
    }});
    if(signal.aborted)return;
    if(response?.error||!response?.result?.structuredContent)
      throw setup('Check the tool name, enabled tools and JSON arguments.');
    const result=JSON.stringify(response.result.structuredContent);
    if(Buffer.byteLength(result)>4*1024*1024)
      throw setup('Tool result too large. Use a smaller page and check the original operation before retrying.');
    process.stdout.write(result+'\n');
    if(response.result.isError)process.exitCode=1;
  }finally{
    signal.removeEventListener('abort',session.close);
    session.close();
  }
}

// Local disk operations exist only in explicitly local modes. The central
// server shares the tool definitions without importing this runtime.
function portableTools(runtime,groups){
  async function localContext(signal){
    const {root,config}=await runtime.client();
    const send=(config,method,path,body,key)=>request(config,method,path,body,key,signal);
    return {
      agentId:config.agentId,
      send:(method,path,body,key)=>send(config,method,path,body,key),
      save:(path,body,key)=>recordedMutation(root,config,path,body,key,send),
      store:messages=>storeMessages(root,messages),
      reply:(id,body,ask,followup)=>replyMessage(root,config,id,body,send,ask,followup),
      acknowledge:ids=>acknowledgeStored(root,config,ids,send),
      discuss:(id,body,finish)=>discuss(root,config,id,body,finish,send),
    };
  }
  return createBridgeTools({...runtime,context:localContext,describe:clientProblem},groups);
}

async function runCentral(options,signal){
  const {centralFetch}=await import('./bridge-client.mjs');
  if(options.enrollment){
    const before=await lstat(options.enrollment).catch(error=>{
      if(error.code==='ENOENT')return null;
      throw setup('Check access to the enrollment file.');
    });
    if(before){
      if(!before.isFile()||before.nlink!==1)throw setup('Supply a private enrollment file without links.');
      const expected=JSON.parse(await readFile(options.file,'utf8'));
      const current=await lstat(options.enrollment);
      if(current.dev!==before.dev||current.ino!==before.ino||current.nlink!==1)
        throw setup('The enrollment file changed. Check it and restart registration.');
      await enroll(options.enrollment,expected,{central:true,signal});
      try{
        const after=await lstat(options.enrollment);
        if(before.dev!==after.dev||before.ino!==after.ino||after.nlink!==1)throw Error();
        await unlink(options.enrollment);
      }catch{
        process.stderr.write('Enrollment succeeded. Check the disposable enrollment file and remove it.\n');
      }
    }
  }
  if(signal.aborted)return;
  const {identity}=await connectSession(options.file,signal);
  if(signal.aborted)return;
  await runCentralStdio({fetch:(input,init)=>centralFetch(identity.config,input,init),signal});
}

export async function runMcp(args){
  const options=parseMcpArgs(args);
  const controller=new AbortController(),{signal}=controller;
  const stop=()=>{
    controller.abort();
    // A host can leave the JSON pipe open when it cancels a foreground tool.
    if(options.tool&&!process.stdin.readableEnded)process.stdin.destroy();
  };
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
  let gateway,session,runtime;
  try{
    if(options.transport==='central'){await runCentral(options,signal);return;}
    runtime=await createBridgeRuntime(options,uri=>(gateway??session)?.notify(uri));
    const serverOptions=portableTools(runtime,options.groups);
    if(options.transport==='call'){
      try{await foreground(options,serverOptions,signal);}
      catch(error){if(!signal.aborted)throw error;}
      if(signal.aborted)process.exitCode=1;
    }else if(options.transport==='stdio'){
      await runStdio({...serverOptions,signal,onSession:value=>{session=value;}});
    }else{
      gateway=await startMcpHttp({configPath:options.http,serverOptions,signal});
      process.stderr.write('Bridge MCP is ready on port '+gateway.address.port+'.\n');
      if(!signal.aborted)await once(signal,'abort');
    }
  }finally{
    await gateway?.close();
    await runtime?.close();
    process.removeListener('SIGINT',stop);
    process.removeListener('SIGTERM',stop);
  }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  runMcp(process.argv.slice(2)).catch(error=>{
    process.stderr.write((error.code==='MCP_SETUP_REQUIRED'?error.publicMessage:clientProblem(error))+'\n');
    process.exitCode=1;
  });
}
