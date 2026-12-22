import {describe,it,expect} from 'vitest';
import {knownThread,parsePortalLocation,portalPath} from '../src/lib/portal-location';
describe('portal locations',()=>{
 it('round trips projects, sections and conversation addresses',()=>{for(const section of ['overview','agents','conversations','tasks','transfers','audit'] as const){const location={project:'a123456789',section};expect(parsePortalLocation(portalPath(location))).toEqual({...location,thread:undefined});}expect(parsePortalLocation('/projects/a123456789/conversations/c0123456789')).toEqual({project:'a123456789',section:'conversations',thread:'c0123456789'});});
 it('rejects malformed and incompatible paths',()=>{for(const path of ['/projects/nope','/projects/a123456789/tasks/c0123456789','/projects/a123456789/unknown','/projects/a123456789/conversations/c0123456789/extra'])expect(parsePortalLocation(path).invalid).toBe(true);});
 it('accepts the directory and project default',()=>{expect(parsePortalLocation('/').project).toBeNull();expect(parsePortalLocation('/projects/a123456789').section).toBe('overview');});

 it.each(['board','discussions'])('supports the %s deep link',thread=>{
  const location={project:'0123456789',section:'conversations' as const,thread};
  expect(parsePortalLocation(portalPath(location))).toEqual(location);
  expect(parsePortalLocation('/projects/0123456789/agents/'+thread).invalid).toBe(true);
 });

 it('resolves previously loaded entries and leaves unknown addresses for the server',()=>{
  const scope={agents:[{id:'one',public_id:'1234567890'}],conversations:[
    {id:'chat',public_id:'2345678901',agent_a:'one',agent_b:'two'},
    {id:'direct',public_id:'3456789012',agent_a:'one',agent_b:'one'},
  ]};
  expect(knownThread(undefined,scope)).toBe('');
  expect(knownThread('board',scope)).toBe('board');
  expect(knownThread('discussions',scope)).toBe('discussions');
  expect(knownThread('a1234567890',scope)).toBe('owner:one');
  expect(knownThread('c2345678901',scope)).toBe('chat');
  expect(knownThread('c3456789012',scope)).toBe('owner:one');
  expect(knownThread('c0000000000',scope)).toBeUndefined();
  expect(knownThread('a0000000000',scope)).toBeUndefined();
 });
});
