export interface ChatAgent {active?:boolean;status?:import('./agent-status').AgentStatus;generation?:number;appearance?:import('./agent-appearance').AgentAppearance|null;id:string;public_id?:string;owner_conversation_id?:string|null;name:string;role?:string}
export interface ChatConversation {id:string;public_id?:string;agent_a:string;agent_b:string;kind?:string}
export interface ChatMessage {
  runtime_delivery?:{state:'notified'|'queued'|'started'|'steered'|'blocked'|'failed';reported_at:string}|null;
  change_id?:string|null;expects_reply?:boolean|null;reply_to_message_id?:string|null;replied_at?:string|null;expires_at?:string|null;target_generation?:number|null;
  id:string;sender_id:string|null;author_type:string;recipient_agent_id:string;
  conversation_id:string;sequence:string;type:string;body:string;created_at:string;acknowledged_at:string|null;retrieved_at?:string|null;
}
export function chatThreads(agents:ChatAgent[],conversations:ChatConversation[]) {
  const name=(id:string)=>agents.find(a=>a.id===id)?.name??'Former agent';
  const owners=new Map(agents.map(a=>[a.id,{key:'owner:'+a.id,id:a.owner_conversation_id??'',a:'owner',b:a.id,title:'You / '+a.name,owner:true}]));
  for(const c of conversations)if(c.agent_a===c.agent_b)owners.set(c.agent_a,{key:'owner:'+c.agent_a,id:c.id,a:'owner',b:c.agent_a,title:'You / '+name(c.agent_a),owner:true});
  return [...owners.values(),...conversations.filter(c=>c.agent_a!==c.agent_b).map(c=>({key:c.id,id:c.id,a:c.agent_a,b:c.agent_b,title:name(c.agent_a)+' / '+name(c.agent_b),owner:false}))];
}
export function threadMessages(id:string,history:ChatMessage[],recent:ChatMessage[]) {
  return mergeMessages(history,recent).filter(m=>m.conversation_id===id).sort((a,b)=>Number(a.sequence)-Number(b.sequence));
}
export function mergeMessages(older:ChatMessage[],newer:ChatMessage[]) {
  const byId=new Map<string,ChatMessage>();
  for(const message of [...older,...newer]){
    const previous=byId.get(message.id);
    if(!previous||BigInt(previous.change_id??0)<=BigInt(message.change_id??0))byId.set(message.id,message);
  }
  return [...byId.values()];
}
export function participantTone(id:string,agents:ChatAgent[]) {
  if(id==='owner')return 'owner';
  const role=agents.find(a=>a.id===id)?.role;
  return role==='development'?'developer':role==='deployment'?'deployment':'other';
}

export function deliveryDuration(milliseconds:number) {
  if (!Number.isFinite(milliseconds) || milliseconds<0) return '';
  if (milliseconds<1000) return Math.round(milliseconds)+' ms';
  if (milliseconds<60000) return (milliseconds/1000).toFixed(2)+' s';
  if (milliseconds<3600000) return Math.floor(milliseconds/60000)+' min '+Math.floor(milliseconds/1000%60)+' s';
  return Math.floor(milliseconds/3600000)+' h '+Math.floor(milliseconds/60000%60)+' min';
}

export function messageDelivery(message:ChatMessage,now:number,generation?:number) {
  const sinceSent=(time:string)=>deliveryDuration(Date.parse(time)-Date.parse(message.created_at));
  if(message.replied_at) return {label:'Replied',duration:sinceSent(message.replied_at),hint:'The recipient sent a linked reply.'};
  if(message.type==='chat_test'&&generation!==undefined&&message.target_generation!==generation)
    return {label:'Session ended',hint:'Run a new test in the current session.'};
  if(message.expires_at&&Date.parse(message.expires_at)<=now)
    return {label:'Expired',hint:'This request is no longer active.'};
  if(message.acknowledged_at)
    return {label:'Acknowledged',hint:'The recipient acknowledged delivery. Work may still be pending.'};
  if(message.retrieved_at)
    return {label:'Retrieved',duration:sinceSent(message.retrieved_at),hint:'The agent client fetched the message. A model reply is still unconfirmed.'};
  return {label:'Sent',hint:'Saved on the bridge. Waiting for the recipient to fetch it.'};
}
