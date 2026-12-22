'use client';

import {PackageHandoff,type HostedPackage} from './PackageHandoff';
import {AccessDurationFields,readAccessDays} from './AccessDurationFields';

import {AdministrationPanel} from './AdministrationPanel';
import {AgentAvatar} from './AgentAvatar';
import {knownThread,parsePortalLocation,portalPath,type PortalLocation} from '../lib/portal-location';
import {NewAgentInstructions} from './AgentInstructionsFields';
import {promptTemplateNames} from '../lib/agent-instructions';
import {AgentSetupPrompt,SharedMcpAddress,type SetupPrompt,type ChatTest} from './AgentSetupPrompt';
import {DecisionButton, OwnerDecisionReview, type DecisionResult, type PendingDecision} from './OwnerDecisions';
import { browserRequestKey } from '../lib/browser-request-key';
import type { AgentStatus } from '../lib/agent-status';
import {credentialStatus} from '../lib/agent-dashboard';
import {AgentContact,useAgentClock} from './AgentContact';
import { AgentLights } from './AgentLiveStatus';
import { AgentPairMap } from './AgentPairMap';
import { ProjectOverview } from './ProjectOverview';
import { WorkspaceBanner } from './WorkspaceBanner';
import { WorkspaceOverview } from './WorkspaceOverview';
import { ProjectDirectory, type DirectoryProject } from './ProjectDirectory';

import { useCallback, useEffect, useEffectEvent, useRef, useState, type FormEvent } from 'react';
import {AgentPromptPreview} from './AgentPromptPreview';
import {ProjectSetup} from './ProjectSetup';
import { ConversationPanel } from './ConversationPanel';
import {ProjectUpdateContext,useProjectUpdates} from './useProjectUpdates';
import { TransferDetails, type EndpointAttempt, type TransferReceipt } from './TransferDetails';
import { APIProblem, api, Badge, Brand, EmptyState, Icon, Modal, Notice, problemText, ThemeToggle, type IconName } from './ui';

type Project = { id: string; name: string; client_label: string; state: 'active' | 'paused' | 'archived'; created_at: string };
type Environment = { id: string; name: string };
type Agent = { owner_conversation_id?:string|null; appearance?:import('../lib/agent-appearance').AgentAppearance|null; description?:string|null; public_id?:string; prompt_template?:import('../lib/agent-instructions').PromptTemplate; chat_visible?:boolean; host_metrics?: import("../lib/host-metrics").HostMetrics | null; host_metrics_at?: string | null; status: AgentStatus; id: string; name: string; role: 'development' | 'deployment'; environment_id: string; active: boolean; has_session: boolean; last_seen_at: string | null; generation: number; key_bound: boolean; access_mode: 'none' | 'pending' | 'signed'; chat_test?: ChatTest | null; recipient_key?: { scheme: string; public_key: string; fingerprint: string } | null };
type Credential = { id: string; agent_id: string; expires_at: string | null; claim_before: string | null; revoked_at: string | null; created_at: string };
type Pairing = { agent_a: string; agent_b: string; environment_id: string };
type Message = { id: string; sender_id: string | null; author_type: string; recipient_agent_id: string; conversation_id: string; sequence: string; type: string; body: string; created_at: string; acknowledged_at: string | null; retrieved_at?: string | null };
type Task = { id: string; title: string; instructions: string; assignee_id: string; state: string; updated_at: string; result: unknown };
type Audit = { id: string; actor_id: string; action: string; resource_id: string; created_at: string };
type Transfer = { id: string; current_offer_id?: string | null; manifest?: { filename?: string; file_name?: string; size?: number | string; byte_length?: number | string; sha256?: string }; filename?: string; file_name?: string; direction?: string; state: string; cleanup_state?: string; byte_length?: number | string; sha256?: string; offers?: EndpointAttempt[]; receipts?: TransferReceipt[]; created_at?: string };
export type Snapshot = { project: Project; environments: Environment[]; agents: Agent[]; credentials: Credential[]; pairings: Pairing[]; messages: Message[]; tasks: Task[]; audit: Audit[]; conversations: { public_id?:string;id: string; agent_a: string; agent_b: string }[]; transfers?: Transfer[]; packages?: HostedPackage[]; pending_decisions?: PendingDecision[] };
type View = 'overview' | 'agents' | 'messages' | 'tasks' | 'transfers' | 'audit';
type Dialog = { type: 'extend-validity' } | { type: 'rename'; agent: Agent } | { type: 'delete'; project: DirectoryProject } | { type: 'project' } | { type: 'environment' } | { type: 'agent' } | { type: 'pair' } | { type: 'recipient-key'; agent: Agent } | { type: 'cancel'; task: Task } | { type: 'credential'; agent: Agent; rotate: boolean } | { type: 'confirm'; title: string; description: string; button: string; path: string; body: unknown };
const tabs: { id: View; label: string; icon: IconName }[] = [
  { id: 'overview', label: 'Overview', icon: 'projects' }, { id: 'agents', label: 'Agents & access', icon: 'agents' },
  { id: 'messages', label: 'Conversations', icon: 'messages' }, { id: 'tasks', label: 'Tasks', icon: 'tasks' },
  { id: 'transfers', label: 'Transfers', icon: 'transfer' }, { id: 'audit', label: 'Audit', icon: 'audit' },
];
function date(value?: string | null) { if (!value) return 'No contact yet'; const parsed = new Date(value); return Number.isNaN(parsed.getTime()) ? 'Date unavailable' : parsed.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); }
function label(value: string) { return value.replaceAll('_', ' ').replaceAll('.', ' '); }
function stateTone(value: string) { return ['active', 'completed', 'verified'].includes(value) ? 'success' : ['paused', 'failed', 'needs_reconciliation', 'cancel_requested'].includes(value) ? 'warning' : 'neutral'; }
function dialogTitle(dialog: Dialog) {
  switch (dialog.type) {
    case 'extend-validity': return 'Extend Agent Validity';
    case 'rename': return 'Rename agent';
    case 'delete': return `Delete ${dialog.project.name}?`; case 'project': return 'Create a project'; case 'environment': return 'Add an environment';
    case 'agent': return 'Add an agent'; case 'pair': return 'Pair your agents';
    case 'recipient-key': return 'File encryption key (advanced)'; case 'cancel': return 'Request task cancellation';
    case 'credential': return dialog.rotate ? 'Replace access' : 'Set up agent';
    case 'confirm': return dialog.title;
  }
}
function dialogAction(dialog: Dialog) {
  switch (dialog.type) {
    case 'extend-validity': return 'Extend validity';
    case 'rename': return 'Save name';
    case 'delete': return 'Delete project'; case 'project': return 'Create project'; case 'environment': return 'Add environment';
    case 'agent': return 'Create agent'; case 'pair': return 'Pair agents';
    case 'recipient-key': return 'Save public key'; case 'cancel': return 'Request cancellation';
    case 'credential': return dialog.rotate ? 'Generate replacement prompt' : 'Generate setup prompt';
    case 'confirm': return dialog.button;
  }
}

export function OwnerPortal() {
  const [administrator,setAdministrator]=useState<{name:string;username?:string;role:'platform'|'project'}|null>(null);
  const [location,setLocation]=useState<PortalLocation|null>(null);
  const [threadSelection,setThreadSelection]=useState('');
  function navigate(next:PortalLocation){const path=portalPath(next);if(window.location.pathname!==path)window.history.pushState(null,'',path);setLocation(next);setNotice('');setDialog(null);setPreviewAgent(null);setSetupPrompt(null);setDecisionId(null);}
  function setView(next:View){navigate({project:location?.project??null,section:next==='messages'?'conversations':next});setViewState(next);setThreadSelection('');setMessageRecipient('');}
  function selectThread(key:string,publicId?:string){
    const agent=key.startsWith('owner:')?snapshot?.agents.find(a=>a.id===key.slice(6)):undefined;
    const conversation=snapshot?.conversations.find(c=>c.id===key);
    const thread=key==='board'||key==='discussions'?key:agent?.public_id?'a'+agent.public_id:conversation?.public_id?'c'+conversation.public_id:publicId?'c'+publicId:undefined;
    navigate({project:location?.project??null,section:'conversations',thread});setThreadSelection(key);
  }
  const [setupPrompt,setSetupPrompt]=useState<SetupPrompt|null>(null);
  const [decisionId,setDecisionId]=useState<string|null>(null);
  const [resolvedDecisions,setResolvedDecisions]=useState<Set<string>>(()=>new Set());
  const [previewAgent,setPreviewAgent]=useState<Agent|null>(null);
  const [messageRecipient, setMessageRecipient] = useState('');
  const [projects, setProjects] = useState<DirectoryProject[]>([]); const [selectedId, setSelectedId] = useState<string | null>(null); const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [authRequired,setAuthRequired]=useState(false);
  const [view, setViewState] = useState<View>('overview'); const [loading, setLoading] = useState(true); const [error, setError] = useState(''); const [notice, setNotice] = useState('');
  const [dialog, setDialog] = useState<Dialog | null>(null); const [dialogError, setDialogError] = useState(''); const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0); const [filter, setFilter] = useState(''); const [pairDeveloper, setPairDeveloper] = useState('');
  const [mobileNav, setMobileNav] = useState(false); const [lastRefresh, setLastRefresh] = useState<string | null>(null);
  const clock=useAgentClock();
  // One project stream drives presence, approvals, setup, chat and discussions.
  // Background snapshots still reconcile changes without a live signal.
  const updates=useProjectUpdates(selectedId??'',!!selectedId&&!authRequired);
  const refreshPresence=useRef<()=>void>(()=>{});
  useEffect(()=>{if(updates.revision)refreshPresence.current();},[updates.revision]);
  const serverTime=useAgentClock(snapshot?.agents[0]?.status);
  const refreshSetup = useCallback(() => setRevision(value => value + 1), []);
  const consumePrompt=useCallback((id:string)=>{
    setSetupPrompt(current=>current&&'enrollment_id' in current&&current.enrollment_id===id&&current.prompt
      ? {...current,prompt:''}:current);
  },[]);
  const feedStale = !!error || !lastRefresh || clock - new Date(lastRefresh).getTime() > 15_000;

  const extensionRequest = useRef<{days:number|null;key:string} | null>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const settingsRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (!mobileNav) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusable = () => Array.from(sidebarRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], summary') ?? []);
    focusable()[0]?.focus();
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); setMobileNav(false); }
      if (event.key === 'Tab') {
        const items = focusable(); const first = items[0]; const last = items.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    };
    const desktop = matchMedia('(min-width: 840px)');
    const resize = () => { if (desktop.matches) setMobileNav(false); };
    document.addEventListener('keydown', keyboard); desktop.addEventListener('change', resize);
    return () => {
      document.removeEventListener('keydown', keyboard); desktop.removeEventListener('change', resize);
      document.body.style.overflow = previousOverflow; previousFocus?.focus();
    };
  }, [mobileNav]);
  const currentLocation=useEffectEvent(()=>location);
  const restoreHistory=useEffectEvent(()=>{
    const next=parsePortalLocation(window.location.pathname);
    setLocation(next);
    setDialog(null);setPreviewAgent(null);setSetupPrompt(null);setDecisionId(null);setNotice('');
    if(next.section==='conversations'&&location?.section==='conversations'&&next.project===location.project
      && snapshot && projects.some(p=>p.public_id===next.project&&p.id===snapshot.project.id)){
      const selection=knownThread(next.thread,snapshot);
      if(selection!==undefined){setThreadSelection(selection);return;}
    }
    setRevision(value=>value+1);
  });
  useEffect(()=>{
    setLocation(parsePortalLocation(window.location.pathname));
    const restore=()=>restoreHistory();
    window.addEventListener('popstate',restore);
    return()=>window.removeEventListener('popstate',restore);
  },[]);
  useEffect(() => {
    const location=currentLocation();
    if(!location)return;
    let current = true; let needsLogin=false; let timer: ReturnType<typeof setTimeout>; setLoading(true); setError('');
    // Chat has its own incremental message feed. Between full reconciliations,
    // refresh the selected project's participants without loading every project.
    let projectId:string|undefined,fullReadAt=0,inFlight=false,catchUp=false;
    const chat=location.section==='conversations';
    const load = async (signal=false) => {
      if(!current||needsLogin)return;
      if(inFlight){catchUp ||= signal;return;}
      clearTimeout(timer);
      inFlight=true;
      const started = Date.now();
      try {
        if(projectId && (signal || chat) && started-fullReadAt<(chat?60000:5000)) {
          const state=await api<Pick<Snapshot,'project'|'agents'|'environments'|'pairings'|'pending_decisions'>>(`/api/admin/projects/${projectId}/conversation-state`);
          if(current){
            setSnapshot(previous=>previous?.project.id===state.project.id?{...previous,...state}:previous);
            setLastRefresh(new Date(started).toISOString());
            setError('');
          }
          return;
        }
        const listing = await api<{ projects: DirectoryProject[];administrator:{name:string;username?:string;role:'platform'|'project'} }>('/api/admin');
        if(location.invalid)throw new APIProblem('NOT_FOUND','This page does not exist. Return to Projects.',404);
        const target=location.project?listing.projects.find(project=>project.public_id===location.project):null;
        if(location.project&&!target)throw new APIProblem('NOT_FOUND','This project is unavailable or you do not have access. Return to Projects.',404);
        const detail=target?await api<Snapshot>(`/api/admin/projects/${target.id}`):null;
        // In-app switches already have a verified directory entry. Resolve
        // deep links on entry and avoid overwriting a more recent selection.
        const initial=!fullReadAt;
        let selection=initial&&detail?knownThread(location.thread,detail):'';
        if(selection===undefined&&target&&location.thread){
          const resolved=await api<{selection:string;conversation?:Snapshot['conversations'][number]}>(`/api/admin/projects/${target.id}/portal-thread/${location.thread}`);
          selection=resolved.selection;
          if(resolved.conversation&&detail&&!detail.conversations.some(c=>c.id===resolved.conversation!.id))detail.conversations.push(resolved.conversation);
        }
        projectId=target?.id;
        fullReadAt=started;
        if(current){
          setSelectedId(target?.id??null);
          setViewState(location.section==='conversations'?'messages':location.section);
          if(initial&&currentLocation()?.thread===location.thread)setThreadSelection(selection??'');
        }
        if (current) { setAdministrator(listing.administrator);setProjects(listing.projects); setSnapshot(detail); setAuthRequired(false); setError(''); setLastRefresh(new Date(started).toISOString()); }
      } catch (error) { projectId=undefined; if (current) { if(error instanceof APIProblem&&error.status===404){setSnapshot(null);setThreadSelection('');}
        needsLogin=error instanceof APIProblem && error.status===401;setAuthRequired(needsLogin);setError(needsLogin?'Your session has expired. Sign in again to continue.':problemText(error)); } }
      finally {
        inFlight=false;
        if (current) {
          setLoading(false);
          if(!needsLogin&&!document.hidden){
            if(catchUp){catchUp=false;timer=setTimeout(()=>void load(true),60);}
            else timer=setTimeout(load,5000);
          }
        }
      }
    };
    refreshPresence.current=()=>{if(!document.hidden)void load(true);};
    const visibility=()=>{if(document.hidden)clearTimeout(timer);else void load();};
    document.addEventListener('visibilitychange',visibility);
    void load();
    return () => { current = false; refreshPresence.current=()=>{}; clearTimeout(timer); document.removeEventListener('visibilitychange',visibility); };
  }, [location?.area,location?.invalid,location?.project,location?.section,revision]);
  async function selectProject(id:string|null){
    setMessageRecipient('');setThreadSelection('');setSnapshot(null);setMobileNav(false);
    if(!id){setSelectedId(null);navigate({project:null,section:'overview'});return;}
    let target=projects.find(p=>p.id===id);
    if(!target){try{const listing=await api<{projects:DirectoryProject[]}>('/api/admin');setProjects(listing.projects);target=listing.projects.find(p=>p.id===id);}catch(e){setError(problemText(e));return;}}
    if(target){setSelectedId(id);navigate({project:target.public_id,section:'overview'});}
  }
  function open(value: Dialog) {
    extensionRequest.current=null;
    setDialogError('');
    setPairDeveloper('');
    if (value.type==='credential' && !value.rotate && selectedId) {
      const agent=snapshot?.agents.find(item=>item.id===value.agent.id)??value.agent;
      if (agent.key_bound || agent.access_mode==='signed') {
        setSetupPrompt({projectId:selectedId,agentId:agent.id,agentName:agent.name,generation:agent.generation,mode:'reconnect'});
        setDialog(null);
        return;
      }
    }
    setDialog(value);
  }
  function accessFromChat(id:string){
    const agent=snapshot?.agents.find(a=>a.id===id);
    if(!agent)return;
    if(agent.status.connection==='blocked')setView('agents');
    else open({type:'credential',agent,rotate:false});
  }
  function refreshed(message: string) { setRevision(value => value + 1); setNotice(message); }
  async function signOut() { try { await api('/api/auth/sign-out', {}); setSetupPrompt(null); window.location.reload(); } catch (error) { setError(problemText(error)); } }
  const project = snapshot?.project ?? projects.find(project => project.id === selectedId);
  const setupAgent = snapshot?.agents.find(agent => agent.id === setupPrompt?.agentId);
  const base = `/api/admin/projects/${selectedId}`;
  const canReview = !location?.area && !authRequired && snapshot?.project.id === selectedId && snapshot?.project.state === 'active';
  const pendingDecisions = canReview ? (snapshot?.pending_decisions ?? []).filter(decision =>
    Date.parse(decision.expires_at) > serverTime && !resolvedDecisions.has(decision.id)) : [];
  const decisionAction = pendingDecisions.length > 0 ? <DecisionButton count={pendingDecisions.length} onOpen={()=>setDecisionId(pendingDecisions[0].id)}/> : null;
  function nextDecision() {
    if (pendingDecisions.length === 0) {setDecisionId(null);return;}
    const index = pendingDecisions.findIndex(decision => decision.id === decisionId);
    setDecisionId(pendingDecisions[(index + 1) % pendingDecisions.length].id);
  }
  function resolveDecision(result: DecisionResult) {
    setResolvedDecisions(previous => new Set(previous).add(result.id));
    refreshSetup();
  }
  const agentName = (id?: string | null) => snapshot?.agents.find(agent => agent.id === id)?.name ?? (id ? 'Former agent' : 'Bridge');
  const envName = (id: string) => snapshot?.environments.find(environment => environment.id === id)?.name ?? 'Environment';
  const development = snapshot?.agents.filter(agent => agent.role === 'development') ?? [];
  const deployment = snapshot?.agents.filter(agent => agent.role === 'deployment') ?? [];
  const visibleProjects = projects.filter(project => `${project.name} ${project.client_label} ${project.agents.map(agent=>agent.name).join(' ')}`.toLowerCase().includes(filter.toLowerCase()));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!dialog || dialog.type === 'project') return; const data = new FormData(event.currentTarget); setBusy(true); setDialogError('');
    try {
      if (dialog.type === 'extend-validity') {
        const days=readAccessDays(data,'days');
        if(extensionRequest.current?.days!==days)extensionRequest.current={days,key:browserRequestKey()};
        const result=await api<{agents_extended:number;credentials_extended:number;agents_skipped:number}>(`${base}/extend-validity`,{days},extensionRequest.current.key);
        setDialog(null); refreshed(`${days===null?'Set unlimited access':'Extended validity by '+days+' days'} for ${result.agents_extended} agents (${result.credentials_extended} credentials). ${result.agents_skipped ? `${result.agents_skipped} agents had no non-revoked credentials to extend.` : 'Existing configs continue to work.'}`);
      } else if (dialog.type === 'rename') {
        await api(`${base}/agents/${dialog.agent.id}/name`, { name: String(data.get('name')) });
        setDialog(null); refreshed('Agent renamed. New configs include this name; existing configs use it on the next launch.');
      } else if (dialog.type === 'delete') {
        await api(`/api/admin/projects/${dialog.project.id}/delete`, { confirm_name: String(data.get('confirm_name')) }); setDialog(null); refreshed('Project deleted.');
      } else if (dialog.type === 'environment') {
        await api(`${base}/environments`, { name: String(data.get('name')), create_agent:false }); setDialog(null); refreshed('Environment created. Add named agents to it from Agents & access.');
      } else if (dialog.type === 'agent') {
        await api(`${base}/agents`, { name: String(data.get('name')), environment_id: String(data.get('environment_id')), prompt_template: String(data.get('prompt_template')), work_instructions: String(data.get('work_instructions')) }); setDialog(null); refreshed('Agent identity created. Generate its setup prompt to connect it.');
      } else if (dialog.type === 'pair') {
        await api(`${base}/pairings`, { agent_a: String(data.get('agent_a')), agent_b: String(data.get('agent_b')), enabled: true }); setDialog(null); refreshed('Agents paired. They can now discover each other.');
      } else if (dialog.type === 'credential') {
        if (dialog.rotate && data.get('confirm_replacement') !== 'on') {
          setDialogError('Confirm that registration revokes the previous access.');
          return;
        }
        const replaceFileKey = dialog.rotate && data.get('replace_file_key') === 'on'
          ? dialog.agent.recipient_key?.fingerprint : undefined;
        const result=await api<{prompt:string;expires_at:string;enrollment_id:string;mcp_url?:string}>(`${base}/agents/${dialog.agent.id}/enrollment`,{
          expires_days:readAccessDays(data,'expires_days'),replace:dialog.rotate,replace_file_key:replaceFileKey,
        });
        setSetupPrompt({...result,projectId:selectedId!,agentId:dialog.agent.id,agentName:dialog.agent.name,generation:dialog.agent.generation,replacement:dialog.rotate,replaceFileKey:!!replaceFileKey});setDialog(null);setRevision(value=>value+1);
      } else if (dialog.type === 'recipient-key') {
        await api(`${base}/agents/${dialog.agent.id}/recipient-key`, { scheme: 'age', public_key: String(data.get('public_key')).trim() });
        setDialog(null); refreshed('Recipient public key saved. The agent’s private key stays on its machine.');
      } else if (dialog.type === 'cancel') {
        await api(`${base}/tasks/${dialog.task.id}/cancel`, { evidence: String(data.get('evidence')).trim() });
        setDialog(null); refreshed('Cancellation requested. The agents will report the outcome at a safe checkpoint.');
      } else {
        await api(dialog.path, dialog.body);
        setDialog(null); refreshed('Change saved.');
      }
    } catch (error) { setDialogError(problemText(error)); } finally { setBusy(false); }
  }
  function setProjectState(state: Project['state']) {
    open({ type: 'confirm', title: state === 'active' ? 'Resume this project?' : state === 'paused' ? 'Pause new project work?' : 'Archive this project?',
      description: state === 'active' ? 'Authorized agents will be able to claim new work again.' : 'This changes bridge access for new work. A command already running on an agent’s machine will continue until that agent stops it.',
      button: state === 'active' ? 'Resume project' : state === 'paused' ? 'Pause project' : 'Archive project', path: `${base}/state`, body: { state } });
  }
  const recentLimit = (count: number) => <p className="supporting list-limit">Showing {count} recent records, up to 100. Older history is not included in this view.</p>;

  return <ProjectUpdateContext value={updates}><div className={`workspace ${location?.area?'workspace-admin':!selectedId?'workspace-home':'workspace-project'} ${selectedId&&view==='messages'?'workspace-chat':''} ${selectedId&&view==='overview'?'workspace-overview':''}`} ><aside ref={sidebarRef} role={mobileNav ? 'dialog' : undefined} aria-modal={mobileNav || undefined} aria-label={mobileNav ? 'Workspace navigation' : undefined} className={`sidebar ${mobileNav ? 'sidebar-open' : ''}`}><Brand/><button className="icon-button mobile-nav-close" aria-label="Close navigation" onClick={() => setMobileNav(false)}><Icon name="close"/></button><nav aria-label="Workspace"><button className={`nav-item ${!selectedId&&!location?.area ? 'selected' : ''}`} onClick={() => selectProject(null)}><Icon name="projects"/>Projects<span className="nav-count">{projects.length}</span></button></nav><div className="sidebar-projects"><span className="sidebar-label">Your projects</span>{projects.length ? projects.map(project => <button key={project.id} className={`project-nav-item ${selectedId === project.id ? 'selected' : ''}`} onClick={() => selectProject(project.id)}><span className="project-dot"/>{project.name}</button>) : <p>Projects will appear here after you create one.</p>}</div><div className="sidebar-foot">{administrator?.role==='platform'&&<button className="button button-text" aria-current={location?.area==='administration'?'page':undefined} onClick={()=>{navigate({project:null,section:'overview',area:'administration'});setMobileNav(false);}}><Icon name="shield"/>Administration</button>}<button className="button button-text" aria-current={location?.area==='account'?'page':undefined} onClick={()=>{navigate({project:null,section:'overview',area:'account'});setMobileNav(false);}}><Icon name="settings"/>My account</button><div className="owner-label"><span className="owner-avatar"><Icon name="shield"/></span><span>{administrator?.name??'Administrator'}<small>{administrator?.role==='project'?'Project administrator':'Platform administrator'}</small></span></div><button className="button button-text" onClick={signOut}><Icon name="logout"/>Sign out</button></div></aside>{mobileNav && <button className="nav-scrim" aria-label="Close navigation" onClick={() => setMobileNav(false)}/>}
    <div className="workspace-body" inert={mobileNav}><header className="topbar"><button className="icon-button mobile-menu" aria-label="Open navigation" onClick={() => setMobileNav(true)}><Icon name="menu"/></button>{location?.area?<span className="workspace-label">Workspace settings</span>:selectedId?<label className="titanium-project-picker"><span className="sr-only">Choose project</span><select value={selectedId} onChange={event=>void selectProject(event.target.value||null)}><option value="">All projects</option>{projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>:<label className="home-search"><Icon name="search"/><input type="search" aria-label="Search projects, clients or agents" placeholder="Search projects, clients or agents…" value={filter} onChange={event=>setFilter(event.target.value)}/></label>}<div className="topbar-actions">{decisionAction}<span className={`live-feed ${feedStale ? 'feed-stale' : ''}`} role="status">{feedStale ? 'Updates unavailable' : selectedId && updates.mode==='streaming' ? 'Live updates' : 'Status every 5s'}</span><span className="contact-label">{lastRefresh ? `Updated ${new Date(lastRefresh).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}` : 'Connecting…'}</span><button className="icon-button" onClick={() => setRevision(value => value + 1)} disabled={loading} aria-label="Refresh workspace" title="Refresh workspace"><Icon name="refresh"/></button><ThemeToggle/></div></header>
    <main id="main-content" className="workspace-main">{!selectedId&&!location?.area&&<WorkspaceBanner onCreate={administrator?.role==='platform'?()=>open({type:'project'}):undefined}/>}{location?.area&&<AdministrationPanel key={location.area} accountOnly={location.area==='account'} projects={projects} onSaved={()=>setRevision(v=>v+1)}/>}{error && <Notice error>{error}<button className="button button-text" onClick={()=>void selectProject(null)}>Projects</button><button className="button button-text" onClick={() => authRequired?window.location.reload():setRevision(value => value + 1)}>{authRequired?'Sign in again':'Try again'}</button></Notice>}{notice && <div className="notice-row"><Notice>{notice}</Notice><button className="icon-button" aria-label="Dismiss notification" onClick={() => setNotice('')}><Icon name="close"/></button></div>}
      {location?.area?null:!selectedId ? <><div className="page-heading"><div className="home-project-heading"><Icon name="projects"/><div><h1 id="workspace-projects" tabIndex={-1}>Projects</h1><p>Bring your agents together around shared work.</p></div></div></div>
        {loading && !projects.length ? <div className="skeleton-stack workspace-loading" aria-label="Loading projects"><span/><span/><span/></div> : projects.length===0&&administrator?.role==='project'?<EmptyState icon="projects" title="No projects assigned">Ask a platform administrator to assign you to a project.</EmptyState>:projects.length === 0 ? <div className="first-project"><div className="first-project-main"><div className="setup-connection" aria-hidden="true"><span><Icon name="agents"/></span><i/><span className="setup-bridge"><Icon name="bridge"/></span><i/><span><Icon name="agents"/></span></div><h2>Your first connection starts here.</h2><p>Create a project for your client and application. Each project keeps its agents, messages, and permissions together.</p>{administrator?.role!=='project'&&<button className="button button-primary" onClick={() => open({ type: 'project' })}>Create a project<Icon name="arrow"/></button>}</div><aside className="setup-guide"><h3>From project to connection</h3><ol><li><strong>Create the project</strong><span>Name the client and the application.</span></li><li><strong>Add an environment</strong><span>Name the places where your agents will work.</span></li><li><strong>Name the agents</strong><span>Choose their environment and starting instructions.</span></li><li><strong>Launch them locally</strong><span>Paste a setup prompt into each coding agent.</span></li></ol></aside></div> : <section className="project-directory" aria-label="Project directory"><WorkspaceOverview projects={projects} stale={feedStale}/><div className="list-toolbar"><span>{projects.length} {projects.length === 1 ? 'project' : 'projects'}</span>{filter&&<span className="supporting">{visibleProjects.length} matching</span>}</div>{visibleProjects.length ? <ProjectDirectory stale={feedStale} projects={visibleProjects} onOpen={selectProject} onDelete={target => open({ type: 'delete', project: target })} onArchive={target => open({ type: 'confirm', title: `Archive ${target.name}?`, description: 'This blocks agent access to this project. Its assignments and history are retained, and you can resume it later from Project settings. Commands already running on agent machines are not stopped.', button: 'Archive project', path: `/api/admin/projects/${target.id}/state`, body: { state: 'archived' } })}/> : <EmptyState icon="projects" title="No matching projects">Try another project name, client or agent.<button className="button button-text" onClick={()=>setFilter('')}>Clear search</button></EmptyState>}</section>}
        <div className="workspace-note"><Icon name="shield"/><span>Agents in this project link across environments when they sign in.</span></div>
      </> : <><button className="button button-text back-button" onClick={() => selectProject(null)}><Icon name="back"/>All projects</button><div className="page-heading"><div><div className="heading-with-status"><h1>{project?.name ?? 'Project'}</h1>{project && <Badge tone={stateTone(project.state)}>{label(project.state)}</Badge>}</div><p>{project?.client_label ?? 'Loading project details…'}</p></div><div className="button-row">{project && <details ref={settingsRef} className="action-menu"><summary className="button button-outline project-settings-trigger" aria-label="Project settings"><Icon name="settings"/><span><span className="settings-context">Project </span>settings</span></summary><div className="menu-panel">{project.state !== 'active' && <button onClick={() => setProjectState('active')}>Resume project</button>}{project.state === 'active' && <button onClick={() => setProjectState('paused')}>Pause new work</button>}{project.state !== 'archived' && <button onClick={() => setProjectState('archived')}>Archive project</button>}</div></details>}</div></div>
      <nav className="project-tabs" aria-label="Project sections">{tabs.map(tab => <button key={tab.id} aria-current={view === tab.id ? 'page' : undefined} onClick={() => setView(tab.id)}><Icon name={tab.icon}/><span className="project-tab-full">{tab.label}</span><span className="project-tab-short">{tab.id === "messages" ? "Chat" : tab.id === "agents" ? "Agents" : tab.label}</span></button>)}</nav>
      {loading && !snapshot ? <div className="skeleton-stack workspace-loading" aria-label="Loading project"><span/><span/><span/></div> : snapshot && <>
      {view === 'overview' && <ProjectOverview onManage={(id,action) => { const agent=snapshot.agents.find(a=>a.id===id); if(!agent)return; open({type:'confirm',title:action==='revoke'?'Revoke all access?':agent.active?'Disable this agent?':'Enable this agent?',description:action==='revoke'?'All credentials for this agent will stop working. Use Replace access to restore access. Commands already running locally are not stopped.':agent.active?'Bridge access will be disabled until you enable the agent again. Commands already running locally are not stopped.':'Existing valid credentials will work again. Relaunch the agent to connect.',button:action==='revoke'?'Revoke access':agent.active?'Disable agent':'Enable agent',path:action==='revoke'?`${base}/agents/${id}/revoke-access`:`${base}/agents/${id}/state`,body:action==='revoke'?{confirm:true}:{active:!agent.active}}); }} onExtend={() => open({ type: 'extend-validity' })} onRefresh={() => setRevision(value => value + 1)} onConfig={(id,rotate=false) => { const agent=snapshot.agents.find(agent => agent.id===id); if(agent)open({type:'credential',agent,rotate}); }} onMessage={id => { selectThread('owner:'+id); }} snapshot={snapshot} stale={feedStale} onAgents={() => setView('agents')} onTasks={() => setView('tasks')} onAudit={() => setView('audit')} onEnvironment={() => open({ type: 'environment' })} onSettings={() => { if (settingsRef.current) { settingsRef.current.open = true; settingsRef.current.scrollIntoView({ block: 'center' }); settingsRef.current.querySelector('summary')?.focus({ preventScroll: true }); } }}/>}
      {view === 'agents' && <><div className="section-heading agents-heading"><div><h2 className="section-title"><Icon name="agents"/>Agents & access</h2><p>Environments can have multiple agents. Each agent has its own bridge access.</p></div><div className="button-row"><button className="button button-outline" disabled={!snapshot.agents.length} onClick={() => open({ type: 'extend-validity' })}><Icon name="refresh"/>Extend Agent Validity</button><button className="button button-outline" onClick={() => open({ type: 'environment' })}>Add environment</button><button className="button button-primary" disabled={!snapshot.environments.length} onClick={() => open({ type: 'agent' })}><Icon name="plus"/>Add agent</button></div></div>{snapshot.agents.length ? <div className="agent-list">{snapshot.agents.map(agent => <article className="agent-row" key={agent.id}><div className="agent-identity"><AgentAvatar appearance={agent.appearance} className="agent-avatar"/><div><h3><button className="agent-name-button" onClick={()=>setPreviewAgent(agent)} aria-label={'Configure '+agent.name}>{agent.name}</button></h3><p className="agent-meta"><span>{promptTemplateNames[agent.prompt_template??agent.role]} · {envName(agent.environment_id)}</span><Badge tone={agent.active ? 'success' : 'neutral'}>{agent.active ? 'Enabled' : 'Disabled'}</Badge></p></div></div><div className="agent-contact"><AgentLights status={agent.status} stale={feedStale}/><small>{feedStale ? 'Status unavailable' : agent.status?.reason}</small><AgentContact status={agent.status} stale={feedStale}/>{agent.recipient_key && <small>Recipient encryption key provisioned</small>}</div><div className="agent-actions"><button className="button button-outline" aria-label={(agent.key_bound||agent.access_mode==='signed'?'Reconnect ':'Set up ')+agent.name} onClick={() => open({ type: 'credential', agent, rotate: false })}><Icon name="copy"/>{agent.key_bound||agent.access_mode==='signed'?'Reconnect':'Set up agent'}</button><details className="action-menu"><summary className="button button-text">Manage<Icon name="settings"/></summary><div className="menu-panel"><button onClick={()=>setPreviewAgent(agent)}>Agent settings</button><button onClick={() => open({ type: 'rename', agent })}>Rename agent</button>{(agent.key_bound||agent.access_mode==='signed')&&<button disabled={!agent.active||snapshot.project.state==='archived'} onClick={() => open({ type: 'credential', agent, rotate: true })}>Replace access</button>}<button onClick={() => open({ type: 'recipient-key', agent })}>{agent.recipient_key ? 'Update file encryption key' : 'File encryption key (advanced)'}</button><button onClick={() => open({ type: 'confirm', title: agent.active ? 'Disable this agent?' : 'Enable this agent?', description: agent.active ? 'The agent will lose bridge access. Commands already running locally are not stopped.' : 'Existing valid credentials will work again for this agent.', button: agent.active ? 'Disable agent' : 'Enable agent', path: `${base}/agents/${agent.id}/state`, body: { active: !agent.active } })}>{agent.active ? 'Disable agent' : 'Enable agent'}</button></div></details></div></article>)}</div> : <EmptyState icon="agents" title="Add your first agent">Create and name agents for this project. Credentials stay separate from their instruction files.</EmptyState>}
        <section className="content-section"><div className="section-heading"><div><h2 className="section-title"><Icon name="link"/>Permitted pairs</h2><p>Project agents link automatically on sign-in, including agents in the same environment, unless you disable their communication here. Enabling a pair also grants access to eligible retained board posts.</p></div><button className="button button-outline" onClick={() => open({ type: 'pair' })} disabled={snapshot.agents.filter(a => a.active).length < 2}><Icon name="plus"/>Pair agents</button></div><AgentPairMap key={snapshot.project.id} onBulk={async (input)=>{const result=await api<{pairings:Snapshot['pairings']}>(`${base}/pairings/bulk`,input);setSnapshot(current=>current&&current.project.id===snapshot.project.id?{...current,pairings:result.pairings}:current);refreshed('Saved. Communication settings apply immediately.');}} onToggle={async (agent_a,agent_b,enabled)=>{await api(`${base}/pairings`,{agent_a,agent_b,enabled});setSnapshot(current=>current&&current.project.id===snapshot.project.id?{...current,pairings:[...current.pairings.filter(pair=>!((pair.agent_a===agent_a&&pair.agent_b===agent_b)||(pair.agent_a===agent_b&&pair.agent_b===agent_a))),...(enabled?[{agent_a,agent_b,environment_id:current.agents.find(agent=>agent.id===agent_a)!.environment_id}]:[])]}:current);refreshed(`Agent communication ${enabled?'enabled':'disabled'}.`);}} agents={snapshot.agents} environments={snapshot.environments} pairings={snapshot.pairings} stale={feedStale}/><details className="pair-map-details"><summary>Manage existing pairs ({snapshot.pairings.length})</summary>{snapshot.pairings.length ? <div className="pairing-list">{snapshot.pairings.map(pair => <div className="pairing-row" key={`${pair.agent_a}-${pair.agent_b}`}><span>{agentName(pair.agent_a)}</span><Icon name="transfer"/><span>{agentName(pair.agent_b)}</span><Badge>{envName(pair.environment_id)}</Badge><button className="button button-text" onClick={() => open({ type: 'confirm', title: 'Remove this pairing?', description: 'These agents will no longer discover or communicate with each other. This stays disabled after sign-in until you enable it again.', button: 'Remove pairing', path: `${base}/pairings`, body: { ...{ agent_a: pair.agent_a, agent_b: pair.agent_b }, enabled: false } })}>Remove</button></div>)}</div> : <p className="inline-empty">Environment agents link when they sign in. You can also permit a pair before launch.</p>}</details></section>
        <section className="content-section">
          <div className="section-heading"><div><h2 className="section-title"><Icon name="key"/>Issued credentials</h2>
            <p>Setup prompts expire after 30 minutes. The agent must register before it can use its access.</p>
          </div></div>
          {snapshot.credentials.length ? <div className="table-scroll readable-records" tabIndex={0} role="region" aria-label="Issued credentials">
            <table role="table"><thead><tr><th scope="col">Agent</th><th scope="col">Created</th><th scope="col">Expires</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>{snapshot.credentials.map(credential => {
                const status=credentialStatus(credential,serverTime);
                return <tr key={credential.id}>
                  <td data-label="Agent">{agentName(credential.agent_id)}</td>
                  <td data-label="Created">{date(credential.created_at)}</td>
                  <td data-label="Expires">{credential.claim_before?'Prompt · '+date(credential.claim_before):credential.expires_at===null?'Unlimited':date(credential.expires_at)}</td>
                  <td data-label="Status"><Badge tone={status==='Valid'?'success':'neutral'}>{status}</Badge></td>
                  <td data-label="Actions">{!credential.revoked_at && <button className="button button-text" onClick={() => open({
                    type: 'confirm', title: credential.claim_before?'Cancel this setup prompt?':'Revoke this credential?',
                    description: credential.claim_before?'The agent will need a new prompt to register. Existing installations keep their access.':'Requests using this credential will be rejected. This cannot stop a command already running on the agent’s machine.',
                    button: credential.claim_before?'Cancel prompt':'Revoke credential', path: `${base}/credentials/${credential.id}/revoke`, body: credential.claim_before?{unclaimed_only:true}:{}
                  })}>{credential.claim_before?'Cancel prompt':'Revoke'}</button>}</td>
                </tr>;
              })}</tbody>
            </table>
          </div> : <p className="inline-empty">No credentials issued. Choose an agent above to set it up.</p>}
        </section></>}
      {view === 'messages' && <ConversationPanel mobileDecisionAction={decisionAction} onAccess={accessFromChat} stale={feedStale} key={selectedId} selectionKey={threadSelection} onSelect={selectThread} initialRecipient={messageRecipient} projectId={selectedId} agents={snapshot.agents} messages={snapshot.messages} conversations={snapshot.conversations} pairings={snapshot.pairings} onSent={() => setRevision(value=>value+1)} />}
      {view === 'tasks' && <section className="content-section records-section"><div className="section-heading"><div><h2 className="section-title"><Icon name="tasks"/>Tasks</h2><p>Work requested and reported by your agents.</p></div></div>{snapshot.tasks.length ? <div className="task-list">{snapshot.tasks.map(task => <details className="task-entry" key={task.id}><summary><Icon name="tasks"/><span><strong>{task.title}</strong><small>{agentName(task.assignee_id)} · {date(task.updated_at)}</small></span><Badge tone={stateTone(task.state)}>{label(task.state)}</Badge><Icon name="chevron"/></summary><div className="task-detail"><h3>Instructions</h3><p className="preserve-lines">{task.instructions}</p>{!['completed', 'failed', 'cancelled', 'cancel_requested'].includes(task.state) && <button className="button button-outline" onClick={() => open({ type: 'cancel', task })}>Request cancellation</button>}{task.result !== null && task.result !== undefined && <><h3>Reported result</h3><pre>{JSON.stringify(task.result, null, 2)}</pre></>}</div></details>)}</div> : <EmptyState icon="tasks" title="No tasks yet">When an agent requests work, its task and reported outcome will appear here.</EmptyState>}{recentLimit(snapshot.tasks.length)}</section>}
      {view === 'transfers' && <section className="content-section records-section"><div className="section-heading"><div><h2 className="section-title"><Icon name="transfer"/>Transfers</h2><p>Review file integrity and recipient work separately. Temporary bytes are removed after verification or expiry; handoff records remain.</p></div></div>{Boolean(snapshot.packages?.length)&&<div className="task-list hosted-package-list"><h3>File handoffs</h3>{snapshot.packages!.map(pkg=><PackageHandoff key={pkg.id} pkg={pkg} agentName={agentName}/>)}{recentLimit(snapshot.packages!.length)}</div>}{snapshot.transfers === undefined ? <EmptyState icon="transfer" title="Transfer records are not available yet">This bridge snapshot does not include transfer records. Agent conversations remain available in the meantime.</EmptyState> : snapshot.transfers.length ? <div className="task-list">{snapshot.transfers.map(transfer => <details className="task-entry" key={transfer.id}><summary><Icon name="transfer"/><span><strong>{transfer.manifest?.filename ?? transfer.manifest?.file_name ?? transfer.filename ?? transfer.file_name ?? 'File transfer'}</strong><small>{label(transfer.direction ?? 'Transfer')} · {(transfer.manifest?.size ?? transfer.manifest?.byte_length ?? transfer.byte_length) !== undefined ? `${Number(transfer.manifest?.size ?? transfer.manifest?.byte_length ?? transfer.byte_length).toLocaleString()} bytes` : 'Size not reported'}</small></span><Badge tone={stateTone(transfer.state)}>{transfer.state === 'verified' ? 'Reported verified' : label(transfer.state)}</Badge><Icon name="chevron"/></summary><TransferDetails transfer={transfer} agentName={agentName}/></details>)}</div> : !snapshot.packages?.length&&<EmptyState icon="transfer" title="No file handoffs yet">An agent can upload a file and attach handoff instructions for its assigned recipient.</EmptyState>}{!!snapshot.transfers?.length && recentLimit(snapshot.transfers.length)}</section>}
      {view === 'audit' && <section className="content-section records-section"><div className="section-heading"><div><h2 className="section-title"><Icon name="audit"/>Audit history</h2><p>Recorded project, access, and communication events.</p></div></div>{snapshot.audit.length ? <div className="table-scroll readable-records" tabIndex={0} role="region" aria-label="Audit records"><table role="table"><thead><tr><th scope="col">Event</th><th scope="col">Actor</th><th scope="col">Recorded</th><th scope="col">Resource</th></tr></thead><tbody>{snapshot.audit.map(event => <tr key={event.id}><td data-label="Event">{label(event.action)}</td><td data-label="Actor">{snapshot.agents.find(agent => agent.id === event.actor_id)?.name ?? (event.actor_id === project?.id ? 'Project' : 'Owner / service')}</td><td data-label="Recorded">{date(event.created_at)}</td><td data-label="Resource" className="mono identifier">{event.resource_id ?? '—'}</td></tr>)}</tbody></table></div> : <EmptyState icon="audit" title="No audit events yet">Recorded actions will appear here as the project is configured and used.</EmptyState>}{recentLimit(snapshot.audit.length)}</section>}
      </>}</>}
    </main><footer className="workspace-footer"><span>Open Agent Bridge</span><span>Agents start locally. Coordination stays here.</span></footer></div>
    {canReview&&decisionId&&<OwnerDecisionReview key={decisionId} path={base}
      decision={pendingDecisions.find(decision=>decision.id===decisionId)} count={pendingDecisions.length} agentName={agentName}
      onNext={nextDecision} onClose={()=>setDecisionId(null)} onRefresh={refreshSetup} onResolved={resolveDecision}/>}
    {dialog?.type==='project'&&<ProjectSetup onClose={()=>setDialog(null)} onCreated={id=>{setDialog(null);selectProject(id);refreshed('Project created with your environments and agents. Generate setup when you are ready.');}}/>}
    {dialog && dialog.type!=='project' && <Modal title={dialogTitle(dialog)} onClose={() => setDialog(null)} busy={busy} className={dialog.type==='credential'?'agent-setup-options':''}><form onSubmit={submit} className="form-stack">{dialogError && <Notice error>{dialogError}</Notice>}
      {dialog.type === 'extend-validity' && <><p>Extend all existing agents in <strong>{project?.name}</strong>.</p><AccessDurationFields name="days" extend/><p className="supporting">Revoked credentials are excluded. Disabled agents stay disabled. Existing configs keep working; their saved expiry date may be older than the current expiry shown here.</p></>}
      {dialog.type === 'rename' && <><label>Agent name<input name="name" required maxLength={120} autoFocus defaultValue={dialog.agent.name}/></label><p>This name appears in the portal, setup prompts and agent console on its next launch.</p></>}

      {dialog.type === 'environment' && <><p>Create an environment, then add and name its agents from Agents & access.</p><label>Environment name<input name="name" required maxLength={114} autoFocus/></label></>}

      {dialog.type === 'agent' && <><label>Agent name<input name="name" required maxLength={120} autoFocus/></label><label>Environment<select name="environment_id" required>{snapshot?.environments.map(environment => <option key={environment.id} value={environment.id}>{environment.name}</option>)}</select></label><NewAgentInstructions busy={busy}/></>}
      {dialog.type === 'pair' && <><p>Permit two agents in this project to communicate directly and read eligible retained board posts from each other.</p><label>First agent<select name="agent_a" value={pairDeveloper} onChange={event => setPairDeveloper(event.target.value)} required><option value="">Select an agent</option>{snapshot?.agents.filter(agent => agent.active).map(agent => <option key={agent.id} value={agent.id}>{agent.name} · {envName(agent.environment_id)}</option>)}</select></label><label>Second agent<select name="agent_b" required disabled={!pairDeveloper} key={pairDeveloper}><option value="">Select an agent</option>{snapshot?.agents.filter(agent => agent.active && agent.id !== pairDeveloper).map(agent => <option key={agent.id} value={agent.id}>{agent.name} · {envName(agent.environment_id)}</option>)}</select></label></>}

      {dialog.type === 'credential' && <>
        <p>Generate a one-time prompt for <strong>{dialog.agent.name}</strong>. The code expires in 30 minutes.</p>
        {snapshot?.credentials.some(c=>c.agent_id===dialog.agent.id&&credentialStatus(c,serverTime)==='Waiting for registration') &&
          <Notice>Generating a new prompt cancels the unused prompt for this agent.</Notice>}
        {dialog.rotate && <p>Current valid access continues until the replacement registers. Registration revokes the old credentials and ends the previous bridge session. Save any unfinished work before using the prompt.</p>}
        <AccessDurationFields name="expires_days"/>
        <SharedMcpAddress address={new URL('/mcp', window.location.origin).href}/>
        {dialog.rotate && dialog.agent.recipient_key && <label className="checkbox-label">
          <input type="checkbox" name="replace_file_key"/>
          <span>Allow a new file encryption key on registration.
            <span className="supporting checkbox-help">Choose this if the new installation lacks the old file key. Senders may need to resend encrypted files.</span>
          </span>
        </label>}
        {dialog.rotate && <label className="checkbox-label"><input type="checkbox" name="confirm_replacement" required/>I understand that registration revokes the previous access.</label>}
      </>}

      {dialog.type === 'recipient-key' && <><p>Encrypt sensitive files so only {dialog.agent.name} can open them. This is separate from bridge sign-in and is not needed for ordinary messages or standard packages.</p><p>New setup prompts register this key automatically through the receiving agent. Use this form only to recover or provision an older installation. Never replace a key based only on a message from another agent.</p><ol className="encryption-key-steps"><li>On the receiving agent’s machine, install the <strong>age</strong> encryption tool.</li><li>Ask that agent to generate a key pair with <code>age-keygen -o recipient-key.txt</code> in a protected folder outside the project.</li><li>Copy the public key beginning with <code>age1</code> shown by that command and paste it below. Keep <code>recipient-key.txt</code> private on that machine.</li></ol><label>Recipient public key<input name="public_key" required pattern="age1[0-9a-z]{58}" defaultValue={dialog.agent.recipient_key?.public_key ?? ''} autoComplete="off" spellCheck={false} placeholder="age1…"/></label>{dialog.agent.recipient_key && <p className="supporting mono">Current fingerprint: {dialog.agent.recipient_key.fingerprint}</p>}<p className="supporting">Verify this public key through your trusted provisioning process. Replacing it changes the recipient for future encrypted transfers.</p></>}
      {dialog.type === 'cancel' && <><p>Request a safe stop for <strong>{dialog.task.title}</strong>. This sends a durable request to the agents; it does not interrupt an in-flight command.</p><label>Reason<textarea name="evidence" required maxLength={12000} rows={4} placeholder="Explain what should stop and why."/></label></>}
      {dialog.type === 'delete' && <><p>Permanently delete this project and its agents, credentials, conversations, tasks and transfer records? This cannot be undone. Files and processes on agent machines are not removed. A deletion audit record is retained.</p><label>Type the project name to confirm<input name="confirm_name" required autoComplete="off" autoFocus placeholder={dialog.project.name}/></label></>}
      {dialog.type === 'confirm' && <p>{dialog.description}</p>}
      <div className="modal-actions"><button type="button" className="button button-text" onClick={() => setDialog(null)} disabled={busy}>Cancel</button><button className={`button ${(['confirm', 'delete'].includes(dialog.type) || (dialog.type==='credential' && dialog.rotate)) ? 'button-danger' : 'button-primary'}`} disabled={busy}>{busy ? 'Saving…' : dialogAction(dialog)}</button></div></form></Modal>}
    {previewAgent&&selectedId&&<AgentPromptPreview key={previewAgent.id} projectId={selectedId} agent={previewAgent} onAction={action=>{
      const agent=previewAgent;setPreviewAgent(null);
      if(action==='setup'||action==='replace')open({type:'credential',agent,rotate:action==='replace'});
      else if(action==='key')open({type:'recipient-key',agent});
      else open({type:'confirm',title:action==='revoke'?'Revoke all access?':agent.active?'Disable this agent?':'Enable this agent?',description:action==='revoke'?'All credentials for this agent will stop working. Use Replace access to restore access. Running commands are not stopped.':'This changes bridge access. Existing credentials are preserved and running commands are not stopped.',button:action==='revoke'?'Revoke access':agent.active?'Disable agent':'Enable agent',path:`${base}/agents/${agent.id}/${action==='revoke'?'revoke-access':'state'}`,body:action==='revoke'?{confirm:true}:{active:!agent.active}});
    }} onClose={()=>{setPreviewAgent(null);setRevision(value=>value+1);}}/>}
    {setupPrompt&&setupPrompt.projectId===selectedId&&<AgentSetupPrompt
      key={'enrollment_id' in setupPrompt ? setupPrompt.enrollment_id : setupPrompt.agentId}
      setup={setupPrompt} mcpAddress={new URL('/mcp', window.location.origin).href} agent={setupAgent}
      stale={feedStale} onConsume={consumePrompt} onRefresh={refreshSetup} onClose={()=>setSetupPrompt(null)}
      onReplace={setupAgent?.active && project?.state !== 'archived' ? ()=>{setSetupPrompt(null);open({type:'credential',agent:setupAgent,rotate:true});} : undefined}
      onConversation={()=>{setSetupPrompt(null);selectThread('owner:'+setupPrompt.agentId);}}/>}
  </div></ProjectUpdateContext>;
}
