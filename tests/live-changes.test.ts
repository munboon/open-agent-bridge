import {randomUUID} from 'node:crypto';
import {Client, Pool} from 'pg';
import {expect,it,vi} from 'vitest';
import {watchChanges} from '../src/lib/live-changes';

it.skipIf(!process.env.TEST_DATABASE_URL)('shares one change feed and restores LISTEN after its connection closes',async()=>{
  const url=new URL(process.env.TEST_DATABASE_URL!);
  if(url.hostname!=='127.0.0.1'||url.port!=='55442'||url.pathname!=='/oab_test')throw Error('Isolated test database required');
  const db=new Pool({connectionString:url.toString()});
  const connect=vi.spyOn(Client.prototype,'connect');
  const controller=new AbortController();
  const channel=`agent:${randomUUID()}` as const;
  const one=watchChanges(db,channel,controller.signal);
  const two=watchChanges(db,channel,controller.signal);
  try{
    await Promise.all([one.wait(1000),two.wait(1000)]);
    expect(connect.mock.instances.length).toBe(1);
    // End only the connection opened for this test's isolated pool.
    const listener=connect.mock.instances[0] as Client;
    await listener.end();
    await expect.poll(()=>connect.mock.instances.length,{timeout:4000}).toBe(2);
    const replacement=connect.mock.instances[1] as Client;
    await expect.poll(async()=> (await replacement.query(
      "SELECT 1 FROM pg_listening_channels() AS c WHERE c='bridge_changes'")).rowCount).toBe(1);
    // Consume the reconciliation signal before checking a new commit.
    await Promise.all([one.wait(50),two.wait(50)]);
    expect(await one.wait(20)).toBe(false);
    await db.query("SELECT pg_notify('bridge_changes',$1)",[channel]);
    expect(await Promise.all([one.wait(500),two.wait(500)])).toEqual([true,true]);
    const pending=one.wait(10000);
    controller.abort();
    expect(await pending).toBe(false);
  }finally{
    controller.abort();
    connect.mockRestore();
    await db.end();
  }
},8000);
