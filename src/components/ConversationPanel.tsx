'use client';

import '../app/live-conversations.css';
import '../app/discussions.css';
import {agentReadiness} from '../lib/agent-contact-labels';
import {ChatDelivery,ChatStatus} from './ChatDelivery';
import {useLiveRead,useProjectUpdates} from './useProjectUpdates';
import {DiscussionPanel} from './DiscussionPanel';
import {MainBoardPanel} from './MainBoardPanel';
import {useAgentClock} from './AgentContact';
import {AgentAvatar} from './AgentAvatar';
import {useEffect,useMemo,useRef,useState,type FormEvent,type ReactNode} from 'react';
import {browserRequestKey} from '../lib/browser-request-key';
import {chatThreads,threadMessages,mergeMessages,participantTone,type ChatAgent,type ChatMessage,type ChatConversation} from '../lib/chat-threads';
import {Badge,EmptyState,Icon,Notice,api,problemText} from './ui';

interface HistoryPage {next_change:string;messages:ChatMessage[];has_more:boolean;next_sequence:number;retention_gap:{removed_through_sequence:number}|null}
interface Props {onAccess?:(agentId:string)=>void;stale?:boolean;embedded?:boolean;selectionKey?:string;onSelect?:(key:string,publicId?:string)=>void;initialRecipient?:string;projectId:string;agents:ChatAgent[];messages:ChatMessage[];conversations:ChatConversation[];pairings?:{agent_a:string;agent_b:string}[];onSent:()=>void;mobileDecisionAction?:ReactNode}

export function ConversationPanel({onAccess,stale=false,embedded=false,selectionKey,onSelect,initialRecipient,projectId,agents,messages,conversations,pairings=[],onSent,mobileDecisionAction}:Props) {
  const {revision,mode,refresh}=useProjectUpdates(projectId);
  const now=useAgentClock(agents[0]?.status);
  function refreshChat(){
    refresh();
    if(embedded)onSent();
  }
  const [liveError,setLiveError]=useState(false);
  const [unseen,setUnseen]=useState(false);
  const [directory,setDirectory]=useState(conversations),[directoryMessages,setDirectoryMessages]=useState<ChatMessage[]>([]);
  const [directoryMore,setDirectoryMore]=useState(false),[directoryBusy,setDirectoryBusy]=useState(false),[directoryError,setDirectoryError]=useState('');
  const [directoryOffset,setDirectoryOffset]=useState(0),[directoryTotal,setDirectoryTotal]=useState(0);
  // A directory search or a delayed refresh must not hide the active chat.
  const [opened,setOpened]=useState<ChatConversation>();
  const threads=useMemo(()=>chatThreads(agents,[...new Map([...(opened?[opened]:[]),...conversations,...directory].map(c=>[c.id,c])).values()]),[agents,conversations,directory,opened]);
  const [selection,setSelection]=useState(initialRecipient?'owner:'+initialRecipient:'');
  const selected=threads.find(t=>t.key===(selectionKey??selection));
  const boardSelected=(selectionKey??selection)==='board'||!(selectionKey??selection);
  const discussionSelected=(selectionKey??selection)==='discussions';
  const key=discussionSelected?'discussions':boardSelected?'board':selected?.key??'', id=selected?.id??'';
  useEffect(()=>{
    if(id&&id!==opened?.id)setOpened(directory.find(c=>c.id===id)??conversations.find(c=>c.id===id));
  },[id,opened?.id,directory,conversations]);
  function rememberDirect(agent:string,conversation:string){
    if(!id&&active.current==='owner:'+agent)setOpened({id:conversation,agent_a:agent,agent_b:agent,kind:'owner'});
  }
  const [collapsed,setCollapsed]=useState<Record<string,boolean>>({});
  const [visibleCounts,setVisibleCounts]=useState<Record<string,number>>({true:30,false:30});
  useEffect(()=>{try{setCollapsed(JSON.parse(localStorage.getItem('oab-chat-groups:'+projectId)??'{}'));}catch{}},[projectId]);
  function toggleGroup(group:string){setCollapsed(old=>{const next={...old,[group]:!old[group]};try{localStorage.setItem('oab-chat-groups:'+projectId,JSON.stringify(next));}catch{}return next;});}
  const active=useRef(key);active.current=key;
  const [boardUnread,setBoardUnread]=useState(0);
  const [search,setSearch]=useState('');
  const directoryGeneration=useRef(0);
  useEffect(()=>{
    directoryGeneration.current++;
    setDirectoryBusy(true);
    setDirectoryError('');
    return ()=>{directoryGeneration.current++;};
  },[projectId,search]);
  useLiveRead(JSON.stringify([projectId,search]),revision,async(current,initial)=>{
    try{
      const result=await api<{conversations:ChatConversation[];messages:ChatMessage[];has_more:boolean;total:number}>(`/api/admin/projects/${projectId}/conversations?q=${encodeURIComponent(search)}`);
      if(!current())return;
      const replace=initial||!result.has_more;
      const newest=new Set(result.conversations.map(c=>c.id));
      setDirectoryError('');
      setDirectory(old=>replace?result.conversations:[...result.conversations,...old.filter(c=>!newest.has(c.id))]);
      setDirectoryMessages(old=>replace?result.messages:mergeMessages(old.filter(m=>!newest.has(m.conversation_id)),result.messages));
      setDirectoryMore(result.has_more);
      setDirectoryTotal(result.total);
      setDirectoryOffset(old=>replace?result.conversations.length:Math.min(result.total,Math.max(old,result.conversations.length)));
    }catch(e){if(current())setDirectoryError(problemText(e));}
    finally{if(initial&&current())setDirectoryBusy(false);}
  },search?180:0);
  async function moreConversations(){
    const version=directoryGeneration.current;setDirectoryBusy(true);
    try{const result=await api<{conversations:ChatConversation[];messages:ChatMessage[];has_more:boolean;total:number}>(`/api/admin/projects/${projectId}/conversations?offset=${directoryOffset}&q=${encodeURIComponent(search)}`);
      if(version!==directoryGeneration.current)return;
      setDirectory(old=>[...new Map([...old,...result.conversations].map(c=>[c.id,c])).values()]);setDirectoryMessages(old=>[...new Map([...old,...result.messages].map(m=>[m.id,m])).values()]);setDirectoryOffset(n=>n+result.conversations.length);setDirectoryMore(result.has_more);setDirectoryTotal(result.total);
    }catch(e){if(version===directoryGeneration.current)setDirectoryError(problemText(e));}finally{if(version===directoryGeneration.current)setDirectoryBusy(false);}
  }
  const latestMessages=useMemo(()=>mergeMessages(directoryMessages,messages).filter(m=>m.type!=='discussion_turn'),[directoryMessages,messages]);
  const latestByThread=useMemo(()=>{
    const byThread=new Map<string,ChatMessage>();
    for(const message of latestMessages){
      const previous=byThread.get(message.conversation_id);
      if(!previous||Number(previous.sequence)<Number(message.sequence))byThread.set(message.conversation_id,message);
    }
    return byThread;
  },[latestMessages]);

  const [findOpen,setFindOpen]=useState(false),[query,setQuery]=useState('');
  const [matchIndex,setMatchIndex]=useState(0);
  const findInput=useRef<HTMLInputElement>(null);
  const findButton=useRef<HTMLButtonElement>(null);
  const messageElements=useRef(new Map<string,HTMLElement>());

  const [showConversation,setShowConversation]=useState(Boolean(initialRecipient));
  useEffect(()=>{if(selectionKey!==undefined){setSelection(selectionKey);setShowConversation(Boolean(selectionKey));}},[selectionKey]);
  const workspace=useRef<HTMLDivElement>(null);
  const backButton=useRef<HTMLButtonElement>(null);
  const listTrigger=useRef<HTMLButtonElement|null>(null);
  const listScroll=useRef(0);
  function openConversation(next:string,trigger?:HTMLButtonElement){
    if(trigger){listTrigger.current=trigger;listScroll.current=window.scrollY;}
    setSelection(next);onSelect?.(next,directory.find(c=>c.id===next)?.public_id);setShowConversation(true);
  }
  function backToConversations(){
    setShowConversation(false);setSelection('');onSelect?.('');
    requestAnimationFrame(()=>{listTrigger.current?.focus({preventScroll:true});window.scrollTo({top:listScroll.current,behavior:'instant'});});
  }
  useEffect(()=>{
    if(!embedded&&showConversation&&window.matchMedia('(max-width:700px)').matches){
      workspace.current?.scrollIntoView({block:'start',behavior:'instant'});
      backButton.current?.focus({preventScroll:true});
      if(follow.current&&viewport.current)viewport.current.scrollTop=viewport.current.scrollHeight;
    }
  },[showConversation,embedded]);
  useEffect(()=>{
    if(!showConversation)return;
    const update=()=>{
      const v=window.visualViewport;
      workspace.current?.style.setProperty('--chat-visible-height',`${v?.height??window.innerHeight}px`);
      workspace.current?.style.setProperty('--chat-visible-top',`${v?.offsetTop??0}px`);
    };
    update();window.visualViewport?.addEventListener('resize',update);window.visualViewport?.addEventListener('scroll',update);
    return()=>{window.visualViewport?.removeEventListener('resize',update);window.visualViewport?.removeEventListener('scroll',update);};
  },[showConversation]);
  const [drafts,setDrafts]=useState<Record<string,string>>({});
  const [replyRequests,setReplyRequests]=useState<Record<string,boolean>>({});
  const expectsReply=replyRequests[key]??true;
  const [history,setHistory]=useState<{id:string;messages:ChatMessage[]}>({id:'',messages:[]});
  const [cursor,setCursor]=useState(0),[hasMore,setHasMore]=useState(false);
  const [gap,setGap]=useState<number|null>(null);
  const [loading,setLoading]=useState(false),[sending,setSending]=useState(false);
  const [error,setError]=useState(''),[notice,setNotice]=useState('');
  const field=useRef<HTMLTextAreaElement>(null);
  const pending=useRef<{signature:string;key:string}|null>(null);
  const generation=useRef(0);
  const viewport=useRef<HTMLDivElement>(null), follow=useRef(true);
  const name=(agentId:string)=>agentId==='owner'?'You':agents.find(a=>a.id===agentId)?.name??'Former agent';
  useEffect(()=>{if(initialRecipient){setSelection('owner:'+initialRecipient);setShowConversation(true);}},[initialRecipient]);
  const refreshHistory=useRef<()=>void>(()=>{});
  useEffect(()=>{
    const request=++generation.current;
    follow.current=true;
    setUnseen(false);setLiveError(false);setQuery('');setMatchIndex(0);setError('');setNotice('');
    setHistory(previous=>previous.id===id?previous:{id,messages:[]});setGap(null);setHasMore(false);setLoading(Boolean(id));
    if(!id)return;
    const path=`/api/admin/projects/${projectId}/conversations/${id}/messages`;
    let change:string|undefined,reading=false,dirty=false;
    async function read(){
      if(reading){dirty=true;return;}
      reading=true;
      try{
        do {
          dirty=false;
          const initial=change===undefined;
          const query=initial?'before_sequence='+Number.MAX_SAFE_INTEGER:'after_change='+change;
          const page=await api<HistoryPage>(path+'?'+query);
          if(request!==generation.current)return;
          change=page.next_change;
          const removed=page.retention_gap?.removed_through_sequence??0;
          setGap(removed||null);
          if(initial){
            setCursor(page.next_sequence);setHasMore(page.has_more);
            setHistory({id,messages:page.messages});
          } else if(page.messages.length||removed){
            setHistory(previous=>{
              const keep=previous.messages.filter(m=>Number(m.sequence)>removed);
              const low=Number(keep[0]?.sequence??0);
              const incoming=page.messages.filter(m=>Number(m.sequence)>=low&&Number(m.sequence)>removed);
              return {id,messages:threadMessages(id,keep,incoming)};
            });
            dirty=dirty||page.has_more;
          }
          setLiveError(false);
        }while(dirty&&request===generation.current);
      }catch{if(request===generation.current)setLiveError(true);}
      finally{reading=false;if(request===generation.current)setLoading(false);}
    }
    refreshHistory.current=()=>void read();
    void read();
    return()=>{generation.current++;refreshHistory.current=()=>{};};
  },[id,key,projectId]);
  useEffect(()=>{if(revision)refreshHistory.current();},[revision]);
  async function loadEarlier(){
    const request=generation.current;const oldHeight=viewport.current?.scrollHeight??0;follow.current=false;setLoading(true);
    try{
      const page=await api<HistoryPage>(`/api/admin/projects/${projectId}/conversations/${id}/messages?before_sequence=${cursor}`);
      if(request!==generation.current)return;
      setHistory(previous=>({id,messages:threadMessages(id,page.messages,previous.messages)}));setCursor(page.next_sequence);setHasMore(page.has_more);
      setGap(page.retention_gap?.removed_through_sequence??null);
      requestAnimationFrame(()=>{if(request===generation.current&&viewport.current)viewport.current.scrollTop+=viewport.current.scrollHeight-oldHeight;});
    }catch(e){if(request===generation.current)setError(problemText(e));}
    finally{if(request===generation.current)setLoading(false);}
  }
  async function send(event:FormEvent){
    event.preventDefault();if(sending||!selected?.owner||!drafts[key]?.trim())return;
    const sentKey=key;setSending(true);setError('');setNotice('');
    const payload={recipient_agent_id:selected.b,body:drafts[key],expects_reply:expectsReply};
    const signature=JSON.stringify(payload);
    if(pending.current?.signature!==signature)pending.current={signature,key:browserRequestKey()};
    try{
      const message=await api<ChatMessage>(`/api/admin/projects/${projectId}/messages`,payload,pending.current.key);
      rememberDirect(selected.b,message.conversation_id);
      pending.current=null;setDrafts(previous=>({...previous,[sentKey]:''}));
      setReplyRequests(previous=>({...previous,[sentKey]:true}));
      if(active.current===sentKey){field.current?.focus({preventScroll:true});setHistory(previous=>({id:message.conversation_id,messages:threadMessages(message.conversation_id,previous.messages,[message])}));setNotice('Message sent.');follow.current=true;}
      refreshChat();
    }catch(e){if(active.current===sentKey)setError(problemText(e));}
    finally{setSending(false);}
  }
  const displayed=useMemo(()=>id?threadMessages(id,history.id===id?history.messages:[],latestMessages)
    .filter(m=>m.type!=='discussion_turn'&&(!gap||Number(m.sequence)>gap)):[],[id,history,latestMessages,gap]);
  const byMessage=useMemo(()=>new Map(displayed.map(message=>[message.id,message])),[displayed]);
  const direct=selected?.owner?agents.find(a=>a.id===selected.b):undefined;
  const testPending=!!direct&&displayed.some(m=>m.type==='chat_test'&&!m.replied_at&&m.target_generation===direct.generation&&Date.parse(m.expires_at??'')>now);
  const needle=query.trim().toLocaleLowerCase();
  const matches=needle?displayed.filter(message=>message.body.toLocaleLowerCase().includes(needle)):[];
  const matchedId=matches[Math.min(matchIndex,Math.max(0,matches.length-1))]?.id;
  function revealMessage(messageId:string){
    const element=messageElements.current.get(messageId),v=viewport.current;
    if(element&&v){follow.current=false;v.scrollTop+=element.getBoundingClientRect().top-v.getBoundingClientRect().top-v.clientHeight/3;}
  }
  function moveMatch(direction:number){
    if(!matches.length)return;
    const index=(matchIndex+direction+matches.length)%matches.length;
    setMatchIndex(index);revealMessage(matches[index].id);
  }
  function highlighted(body:string):ReactNode{
    if(!needle)return body;
    const parts:ReactNode[]=[];const lower=body.toLocaleLowerCase();let start=0,index=lower.indexOf(needle);
    while(index!==-1){parts.push(body.slice(start,index),<mark key={index}>{body.slice(index,index+needle.length)}</mark>);start=index+needle.length;index=lower.indexOf(needle,start);}
    parts.push(body.slice(start));return parts;
  }
  useEffect(()=>{if(matchedId)revealMessage(matchedId);},[matchedId,query]);
  useEffect(()=>{if(findOpen)findInput.current?.focus({preventScroll:true});},[findOpen]);
  const lastMessage=displayed.at(-1)?.id;
  function jumpLatest(){
    follow.current=true;setUnseen(false);
    if(viewport.current)viewport.current.scrollTop=viewport.current.scrollHeight;
  }
  const previousLast=useRef<string|undefined>(undefined);
  useEffect(()=>{
    if(!loading&&follow.current)jumpLatest();
    else if(!loading&&lastMessage&&previousLast.current&&previousLast.current!==lastMessage)setUnseen(true);
    previousLast.current=lastMessage;
  },[lastMessage,key,loading]);
  const filtered=threads.filter(t=>!search||t.title.toLowerCase().includes(search.toLowerCase())||directory.some(c=>c.id===t.id));
  const avatar=(agentId:string)=><span className={'chat-avatar chat-tone-'+participantTone(agentId,agents)} aria-hidden="true">{agentId==='owner'?<span>Y</span>:<AgentAvatar appearance={agents.find(a=>a.id===agentId)?.appearance}/>}</span>;
  return <section className="content-section conversations-section">
    <div className="section-heading"><div><h2 className="section-title"><Icon name="messages"/>Conversations</h2><p>Send messages, follow agent conversations and start group discussions.</p></div></div>
    <div className={"chat-workspace"+(showConversation?" is-conversation-open":"")} ref={workspace}>
      {showConversation&&mobileDecisionAction&&<div className="owner-decision-mobile">{mobileDecisionAction}</div>}
      <nav className="chat-sidebar" aria-label="Project conversations">
        <label className="chat-search"><span className="sr-only">Search conversations</span><Icon name="search"/><input type="search" placeholder="Search conversations" value={search} onChange={e=>setSearch(e.target.value)}/></label>
        {[true,false].map(owner=>{
          const group=String(owner),items=filtered.filter(t=>t.owner===owner).sort((a,b)=>{
            const time=(threadId:string)=>Date.parse(latestByThread.get(threadId)?.created_at??'')||0;
            return time(b.id)-time(a.id)||a.title.localeCompare(b.title);
          }),expanded=Boolean(search)||!collapsed[group];
          return <div className="chat-group" key={group}>
            {!owner&&<button type="button" className={'chat-thread board-thread'+(boardSelected?' is-selected':'')} aria-current={boardSelected?'page':undefined} onClick={event=>openConversation('board',event.currentTarget)} disabled={sending}><span className="chat-avatar chat-tone-owner" aria-hidden="true"><Icon name="messages"/></span><span><strong>Main message board</strong><small>{boardUnread?boardUnread+' unread updates':'Shared project updates'}</small></span></button>}
            {!owner&&<button type="button" className={'chat-thread board-thread'+(discussionSelected?' is-selected':'')} aria-current={discussionSelected?'page':undefined} onClick={event=>openConversation('discussions',event.currentTarget)} disabled={sending}><span className="chat-avatar chat-tone-owner" aria-hidden="true"><Icon name="agents"/></span><span><strong>Group discussions</strong><small>Set a topic and turn limit</small></span></button>}
            <button type="button" className="chat-group-toggle" aria-expanded={expanded} aria-controls={'chat-group-'+group} onClick={()=>toggleGroup(group)}><Icon name="chevron"/><span>{owner?'Your chats':'Agent conversations'}</span><span>{items.length}</span></button>
            {expanded&&<div id={'chat-group-'+group}>
              {items.slice(0,visibleCounts[group]??30).map(t=>{
                const latest=latestByThread.get(t.id);
                return <button type="button" className={'chat-thread'+(key===t.key?' is-selected':'')} aria-current={key===t.key?'page':undefined} key={t.key} onClick={event=>openConversation(t.key,event.currentTarget)} disabled={sending}>{avatar(t.owner?t.b:t.a)}<span><strong>{t.title}</strong><small>{latest?.body??(t.owner?'Start a conversation':'No messages yet')}</small></span></button>;
              })}
              {items.length>(visibleCounts[group]??30)&&<button type="button" className="button button-text" onClick={()=>setVisibleCounts(old=>({...old,[group]:(old[group]??30)+30}))}>Show more conversations</button>}
              {!items.length&&<p className="chat-list-empty">{search?'No matching conversations.':owner?'Add an agent to start chatting.':'Agent conversations appear when agents communicate.'}</p>}
            </div>}
          </div>;
        })}
        {directoryError&&<Notice error>{directoryError}</Notice>}
        {directoryMore&&<button className="button button-text" disabled={directoryBusy} onClick={()=>void moreConversations()}>{directoryBusy?'Loading…':'Load more conversations'}</button>}
        {directoryMore&&<p className="chat-list-empty">{directoryOffset} of {directoryTotal} conversations loaded.</p>}
      </nav>
      {discussionSelected?<div className="chat-pane discussion-container">
        <button className="button button-text chat-back" type="button" ref={backButton} onClick={backToConversations}><Icon name="back"/><span>All conversations</span></button>
        <DiscussionPanel projectId={projectId} agents={agents} pairings={pairings} revision={revision} stale={stale}/>
      </div>:boardSelected?<MainBoardPanel revision={revision} projectId={projectId} agents={agents} pairings={pairings} search={search} onBack={backToConversations} onSent={refreshChat} onUnreadCount={setBoardUnread} onMessageAgent={agentId=>openConversation('owner:'+agentId)}/>:selected?<div className="chat-pane">
        <header className="chat-header"><button type="button" className="button button-text chat-back" ref={backButton} onClick={backToConversations}><Icon name="back"/><span>All conversations</span></button><div className="chat-participants">{avatar(selected.a)}{avatar(selected.b)}<div><h3>{selected.title}</h3><p>{selected.owner?'Direct conversation':'Agent conversation · View only'}</p></div></div>
          <button type="button" className="icon-button chat-find-toggle" ref={findButton} aria-label="Search this conversation" aria-expanded={findOpen} onClick={()=>{setFindOpen(!findOpen);if(findOpen)setQuery('');}}><Icon name="search"/></button>
          {!selected.owner&&<details className="chat-owner-menu"><summary className="icon-button" aria-label="Conversation actions"><Icon name="settings"/></summary><div className="chat-owner-links">{[selected.a,selected.b].map(agentId=><button className="button button-text" key={agentId} onClick={()=>openConversation('owner:'+agentId)}>Message {name(agentId)}</button>)}</div></details>}
        </header>
        {findOpen&&<div className="chat-find">
          <label><span className="sr-only">Find keywords in loaded messages</span><input ref={findInput} type="search" value={query} placeholder="Find in conversation…" onChange={event=>{setQuery(event.target.value);setMatchIndex(0);}} onKeyDown={event=>{if(event.key==='Enter'){event.preventDefault();moveMatch(event.shiftKey?-1:1);}if(event.key==='Escape'){setFindOpen(false);setQuery('');findButton.current?.focus();}}}/></label>
          <div className="chat-find-controls"><span role="status">{needle?matches.length?`${Math.min(matchIndex+1,matches.length)} of ${matches.length} matching messages`:'No matches in loaded messages':'Search loaded messages'}</span><button className="icon-button" aria-label="Previous match" disabled={!matches.length} onClick={()=>moveMatch(-1)}><Icon name="back"/></button><button className="icon-button" aria-label="Next match" disabled={!matches.length} onClick={()=>moveMatch(1)}><Icon name="arrow"/></button></div>
          {hasMore&&<button className="button button-text" disabled={loading} onClick={()=>void loadEarlier()}>{loading?'Loading…':'Load earlier messages to extend search'}</button>}
        </div>}
        {!selected.owner&&<div className="chat-recording-note">
          <div className="chat-peer-status" role="status">{[selected.a,selected.b].map(agentId=>
            <span key={agentId}><strong>{name(agentId)}</strong> · {agentReadiness(agents.find(agent=>agent.id===agentId),stale,now)}</span>)}</div>
          View only. This history covers messages sent through the bridge.
        </div>}
        {direct&&<ChatStatus now={now} onAccess={onAccess} key={direct.id} agent={direct} stale={stale} projectId={projectId} onSent={conversation=>{rememberDirect(direct.id,conversation);refreshChat();}} pending={testPending}/>}
        {(liveError||stale||mode==='polling')&&<p role="status" className="feed-warning">{liveError||stale?'Updates delayed. Reconnecting…':'Checking for updates while the live connection recovers.'}</p>}
        <div className="chat-scroll-area">
        <div className="chat-history" tabIndex={0} role="region" ref={viewport} onScroll={e=>{const v=e.currentTarget;follow.current=v.scrollHeight-v.scrollTop-v.clientHeight<80;if(follow.current)setUnseen(false);}} aria-label={selected.title+' messages'} aria-busy={loading}>
          {error&&<Notice error>{error}</Notice>}
          {hasMore&&<button className="button button-outline chat-earlier" disabled={loading} onClick={()=>void loadEarlier()}>{loading?'Loading…':'Load earlier messages'}</button>}
          {gap!==null&&!hasMore&&<Notice>Earlier messages through sequence {gap} were removed by retention.</Notice>}
          {loading&&!displayed.length?<p className="supporting">Loading conversation…</p>:!displayed.length?<EmptyState icon="messages" title="No messages yet">{selected.owner?'Send your first message below. The agent can collect it when it comes online.':'Messages between these agents will appear here.'}</EmptyState>:<div className="chat-messages">
            {displayed.map((message,index)=>{
              const sender=message.author_type==='owner'?'owner':message.author_type==='agent'?message.sender_id??'system':'system';
              const parent=message.reply_to_message_id?byMessage.get(message.reply_to_message_id):undefined;
              const isOwnerReply=selected.owner&&message.author_type==='agent';
              return <article className={'chat-message'+((selected.owner?sender==='owner':sender===selected.b)?' is-end':' is-start')} key={message.id} ref={element=>{if(element)messageElements.current.set(message.id,element);else messageElements.current.delete(message.id);}} data-search-match={matchedId===message.id||undefined}>
                <div className="chat-message-author">{avatar(sender)}<strong>{sender==='system'?'Bridge system':name(sender)}</strong><time dateTime={message.created_at} title={new Date(message.created_at).toLocaleString()}>{new Date(message.created_at).toLocaleString([], {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})}</time></div>
                {parent&&parent.id!==displayed[index-1]?.id&&<button type="button" className="chat-reply-link" onClick={()=>revealMessage(parent.id)}>Reply to “{parent.body.slice(0,80)}”</button>}
                <div className={'chat-bubble chat-tone-'+participantTone(sender,agents)}>{highlighted(message.body)}</div>
                <div className="chat-receipt">{message.type!=='note'&&<Badge>{message.type.replaceAll('_',' ')}</Badge>}{!isOwnerReply&&<ChatDelivery now={now} message={message} generation={direct?.generation} latest={message.id===lastMessage}/>}</div>
              </article>;
            })}
          </div>}
        </div>
        {unseen&&<button className="button button-primary jump-latest" type="button" onClick={jumpLatest}>Jump to latest</button>}
        </div>
        {selected.owner&&<form className="chat-composer" onSubmit={send}>
          <span className="sr-only" role="status">{notice}</span>
          <label htmlFor="owner-chat-body">Message {name(selected.b)} as yourself</label>
          <textarea ref={field} id="owner-chat-body" value={drafts[key]??''} onChange={event=>{
            const value=event.currentTarget.value;
            setDrafts(previous=>({...previous,[key]:value}));
          }} onKeyDown={event=>{
            // Keep the browser's native Shift+Enter editing and undo behavior.
            // A deferred selection change can move past the next typed letter.
            if(event.key!=='Enter'||event.shiftKey||event.nativeEvent.isComposing||event.keyCode===229)return;
            event.preventDefault();
            const input=event.currentTarget;
            if(input.readOnly)return;
            if(event.altKey){
              if(input.value.length-input.selectionEnd+input.selectionStart>=input.maxLength)return;
              input.setRangeText('\n',input.selectionStart,input.selectionEnd,'end');
              const value=input.value;
              setDrafts(previous=>({...previous,[key]:value}));
            }else if(!event.repeat)input.form?.requestSubmit();
          }} aria-describedby="chat-send-help" required maxLength={16000} rows={2} readOnly={sending} placeholder="Write a message…"/>
          <div className="chat-send-row">
            <p id="chat-send-help">Enter to send · Shift+Enter for a new line</p>
            <label className="chat-request-reply"><input type="checkbox" checked={expectsReply} disabled={sending} onChange={event=>setReplyRequests(old=>({...old,[key]:event.target.checked}))}/>Request a reply</label>
            <button className="button button-primary" disabled={sending||!drafts[key]?.trim()}>{sending?'Sending…':expectsReply?'Send message':'Send note'}<Icon name="arrow"/></button>
          </div>
        </form>}
      </div>:<EmptyState icon="messages" title="No conversations yet">Add an agent to start a conversation.</EmptyState>}
    </div>
  </section>;
}
