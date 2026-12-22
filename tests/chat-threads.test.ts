import {describe,it,expect} from 'vitest';
import {chatThreads,threadMessages,participantTone,deliveryDuration,messageDelivery} from '../src/lib/chat-threads';
describe('separate chat threads',()=>{
  const agents=[{id:'dev',name:'Developer',role:'development'},{id:'prod',name:'Production',role:'deployment'}];
  it('separates delivery to a client from a reply to the original request',()=>{
    const sent={id:'test',conversation_id:'direct',sequence:'1',sender_id:null,author_type:'owner',
      recipient_agent_id:'dev',type:'chat_test',body:'Test',created_at:'2026-01-01T00:00:00Z',
      expires_at:'2026-01-01T00:02:00Z',target_generation:4,acknowledged_at:null};
    const now=Date.parse(sent.created_at);
    expect(messageDelivery(sent,now,4).label).toBe('Sent');
    const read={...sent,retrieved_at:'2026-01-01T00:00:00.009Z'};
    expect(messageDelivery(read,now+9,4)).toMatchObject({label:'Retrieved',duration:'9 ms'});
    const ack={...read,acknowledged_at:'2026-01-01T00:00:01Z'};
    expect(messageDelivery(ack,now+1000,4).label).toBe('Acknowledged');
    expect(messageDelivery(ack,now+120000,4).label).toBe('Expired');
    expect(messageDelivery(ack,now+120000,5).label).toBe('Session ended');
    expect(messageDelivery({...ack,replied_at:'2026-01-01T00:00:08.123Z'},now+120000,5))
      .toMatchObject({label:'Replied',duration:'8.12 s'});
    expect(deliveryDuration(65_000)).toBe('1 min 5 s');
    expect(deliveryDuration(3_600_000)).toBe('1 h 0 min');
    expect(deliveryDuration(-1)).toBe('');
    expect(deliveryDuration(NaN)).toBe('');
  });
  it('preserves owner thread selection when its first message creates a conversation',()=>{
    const before=chatThreads(agents,[]);
    const after=chatThreads(agents,[{id:'direct',agent_a:'dev',agent_b:'dev'},{id:'peer',agent_a:'dev',agent_b:'prod'}]);
    expect(before[0].key).toBe(after[0].key);
    const filtered=chatThreads([{...agents[0],owner_conversation_id:'direct'}],[]);
    expect(filtered[0]).toMatchObject({key:'owner:dev',id:'direct'});
    expect(after.map(t=>[t.key,t.owner])).toEqual([['owner:dev',true],['owner:prod',true],['peer',false]]);
  });
  it('isolates threads, orders by sequence and updates acknowledgement without duplication',()=>{
    const message:any={id:'first',conversation_id:'direct',sequence:'1',acknowledged_at:null};
    const updated={...message,acknowledged_at:'now'};
    expect(threadMessages('direct',[message],[{...message,id:'foreign',conversation_id:'peer'},updated])).toEqual([updated]);
  });
  it('retains former agents and uses consistent speaker colors across chats',()=>{
    expect(chatThreads([],[{id:'old',agent_a:'gone',agent_b:'gone'}])[0].title).toBe('You / Former agent');
    expect(participantTone('dev',agents)).toBe('developer');
    expect(participantTone('prod',agents)).toBe('deployment');
    expect(participantTone('owner',agents)).toBe('owner');
  });
  it('keeps newer delivery receipts when a slower project refresh arrives',()=>{
    const older={id:'question',conversation_id:'peer',sequence:'5',sender_id:'dev',author_type:'agent',
      recipient_agent_id:'prod',type:'note',body:'Ready?',created_at:'2026-01-01T00:00:00Z',
      acknowledged_at:null,change_id:'9007199254740992'};
    const newer={...older,change_id:'9007199254740993',replied_at:'2026-01-01T00:00:01Z'};
    expect(threadMessages('peer',[newer],[older])).toEqual([newer]);
    expect(threadMessages('peer',[older],[newer])).toEqual([newer]);
    expect(threadMessages('peer',[newer],[{...older,change_id:null}])).toEqual([newer]);
  });
});
