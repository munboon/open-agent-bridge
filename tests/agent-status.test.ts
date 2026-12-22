import { describe, expect, it } from 'vitest';
import { agentStatus } from '../src/lib/agent-status';
describe('agent monitoring truth', () => {
  const now = new Date('2026-09-10T04:00:00Z');
  const base = {active:true,project_state:'active',has_session:true,valid_credential:true,last_seen_at:now,working:false,waiting:false,recovery:false,paired:true,task_title:null};
  it('does not infer idle from connection without a reported task', () => {
    expect(agentStatus(base,now)).toMatchObject({connection:'connected',work:'unknown'});
    expect(agentStatus({...base,working:true},now).work).toBe('working');
  });
  it('does not claim a stale session or stale task is live', () => {
    expect(agentStatus({...base,last_seen_at:new Date(now.getTime()-75001),working:true},now)).toMatchObject({connection:'disconnected',work:'unknown'});
    expect(agentStatus({...base,has_credential:false,valid_credential:false,last_seen_at:null},now)).toMatchObject({connection:'setup_needed',provisioned:false});
    expect(agentStatus({...base,has_credential:true,valid_credential:false},now).connection).toBe('blocked');
    expect(agentStatus({...base,has_session:false,working:true},now).connection).toBe('disconnected');
  });
  it('distinguishes unclaimed prompts from signed access', () => {
    expect(agentStatus({...base,valid_credential:false,has_credential:false,pending_enrollment:true},now))
      .toMatchObject({connection:'setup_needed',access_mode:'pending',provisioned:false});
    expect(agentStatus({...base,valid_credential:false,has_credential:false},now))
      .toMatchObject({connection:'setup_needed',access_mode:'none',provisioned:false});
    expect(agentStatus({...base,pending_enrollment:true,key_bound:true},now))
      .toMatchObject({connection:'connected',access_mode:'signed',provisioned:true});
  });
  it('explains missing credentials and never-launched agents', () => {
    expect(agentStatus({...base,valid_credential:false,last_seen_at:null},now)).toMatchObject({connection:'blocked',provisioned:false});
    expect(agentStatus({...base,has_session:false,last_seen_at:null},now).connection).toBe('not_connected');
  });
  it('reports recovery before work and does not mistake absent pairing for disconnect', () => {
    expect(agentStatus({...base,recovery:true,working:true},now).work).toBe('attention');
    expect(agentStatus({...base,paired:false},now)).toMatchObject({connection:'connected',work:'unknown'});
    expect(agentStatus({...base,project_state:'paused'},now).connection).toBe('connected');
    expect(agentStatus({...base,project_state:'archived'},now).connection).toBe('blocked');
  });
  it('uses fresh owner-only reports without allowing heartbeats or new sessions to imply progress',()=>{
    const activity_report={state:'working' as const,title:'Reviewing the handoff',summary:'Running authorized checks.',communication:'native' as const,generation:4,reported_at:now.toISOString()};
    const current={...base,generation:4,activity_report};
    expect(agentStatus(current,now)).toMatchObject({work:'working',activity:{stale:false,communication:'native'}});
    expect(agentStatus({...current,recovery:true},now).work).toBe('attention');
    expect(agentStatus({...current,waiting:true},now).work).toBe('waiting');
    expect(agentStatus({...current,activity_report:{...activity_report,state:'blocked'}},now).work).toBe('attention');
    expect(agentStatus({...current,activity_report:{...activity_report,state:'completed'}},now).work).toBe('idle');
    for(const modified of [{generation:5},{last_seen_at:new Date(now.getTime()-75_001)},{activity_report:{...activity_report,reported_at:new Date(now.getTime()-30*60_000-1).toISOString()}},{activity_report:{...activity_report,reported_at:new Date(now.getTime()+1000).toISOString()}}]){
      expect(agentStatus({...current,...modified},now)).toMatchObject({work:'unknown',activity:{stale:true}});
    }
  });
});
