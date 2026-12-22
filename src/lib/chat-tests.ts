import {recentContactSeconds} from './agent-status';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { activeInstallation, audit } from './agent-auth';
import type { Transaction } from './db';
import { idempotent, sendNotice } from './messaging';
import { fail, inaccessible } from './protocol';

type Actor = {id:string; owner_id:string; project_id:string};

export async function latestChatTests(client:Transaction, project:string, agent?:string) {
  const rows = await client.query(`SELECT a.id AS agent_id, t.* FROM bridge_agents a
    CROSS JOIN LATERAL (
      SELECT m.id,m.conversation_id,m.created_at AS sent_at,m.retrieved_at,m.replied_at,m.expires_at,
        CASE WHEN m.replied_at IS NOT NULL THEN 'replied' WHEN m.expires_at<=clock_timestamp() THEN 'expired' ELSE 'pending' END AS state,
        round(extract(epoch FROM m.replied_at-m.created_at)*1000)::int AS elapsed_ms
      FROM bridge_messages m WHERE m.recipient_agent_id=a.id AND m.project_id=a.project_id AND m.type='chat_test'
        AND m.target_generation=a.generation ORDER BY m.created_at DESC LIMIT 1
    ) t WHERE a.project_id=$1 AND ($2::uuid IS NULL OR a.id=$2) AND a.session_id IS NOT NULL`,[project,agent??null]);
  return new Map(rows.rows.map(({agent_id,...test})=>[agent_id,test]));
}

export async function chatTest(client:Transaction, actor:Actor, agent:string, method:string, body:unknown, key:string|null) {
  const row = (await client.query(`SELECT a.generation,a.active AND p.state='active' AND a.session_id IS NOT NULL
    AND a.last_seen_at>=clock_timestamp()-$3*interval '1 second' AND EXISTS(
      SELECT FROM bridge_credentials k WHERE k.agent_id=a.id AND ${activeInstallation}) AS connected
    FROM bridge_agents a JOIN bridge_projects p ON p.id=a.project_id WHERE a.project_id=$1 AND a.id=$2`,[actor.project_id,agent,recentContactSeconds])).rows[0];
  if (!row) inaccessible();
  const latest = async () => (await latestChatTests(client,actor.project_id,agent)).get(agent)??null;
  if (method==='GET') return {chat_test:await latest()};
  if (method!=='POST') inaccessible();
  z.strictObject({}).parse(body);
  if (!row.connected) fail(409,'AGENT_DISCONNECTED','Connect this agent before sending a chat test.');
  const sent = await idempotent(client,actor.id,`admin/${actor.project_id}/chat-test/${agent}`,key,
    {generation:row.generation},async()=>{
      const current = await latest();
      if (current?.state==='pending') return {id:current.id};
      const notice = await sendNotice(client,actor.project_id,agent,{type:'chat_test',challenge:randomUUID(),generation:row.generation});
      await audit(client,actor,'agent.chat_test',notice.id);
      return {id:notice.id};
    });
  const test = await latest();
  if (sent.id!==test?.id) fail(409,'TEST_SUPERSEDED','A newer chat test has replaced this one.');
  return {chat_test:test};
}
