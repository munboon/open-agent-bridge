export const sections=['overview','agents','conversations','tasks','transfers','audit'] as const;
export type PortalLocation={area?:'administration'|'account';project:string|null;section:typeof sections[number];thread?:string;invalid?:boolean};
export function parsePortalLocation(path:string):PortalLocation {
 if(path==='/administration'||path==='/account')return {project:null,section:'overview',area:path.slice(1) as 'administration'|'account'};
 if(path==='/'||path==='/projects'||path==='/projects/')return {project:null,section:'overview'};
 const match=/^\/projects\/([a-f0-9]{10})(?:\/(overview|agents|conversations|tasks|transfers|audit))?(?:\/(board|discussions|[ac][a-f0-9]{10}))?\/?$/.exec(path);
 if(!match||match[3]&&match[2]!=='conversations')return {project:null,section:'overview',invalid:true};
 return {project:match[1],section:(match[2]??'overview') as PortalLocation['section'],thread:match[3]};
}
export function portalPath(location:PortalLocation){return location.area?'/'+location.area:location.project?`/projects/${location.project}/${location.section}${location.thread?'/'+location.thread:''}`:'/projects';}

// A missing lookup is different from the conversation list (empty string).
// An older conversation can fall outside the current snapshot's first page.
export function knownThread(thread:string|undefined,project:{
  agents:{id:string;public_id?:string}[];
  conversations:{id:string;public_id?:string;agent_a:string;agent_b:string}[];
}){
  if(!thread)return '';
  if(thread==='board'||thread==='discussions')return thread;
  if(thread.startsWith('a')){
    const agent=project.agents.find(a=>a.public_id===thread.slice(1));
    return agent?'owner:'+agent.id:undefined;
  }
  if(thread.startsWith('c')){
    const row=project.conversations.find(c=>c.public_id===thread.slice(1));
    if(row)return row.agent_a===row.agent_b?'owner:'+row.agent_a:row.id;
  }
}
