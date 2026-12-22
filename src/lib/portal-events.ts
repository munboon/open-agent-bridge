import type { Pool } from 'pg';
import { ownerTransaction, projectFor, type Owner } from './admin-service';
import { watchChanges } from './live-changes';
import { requireOwner } from './owner';
import { fail } from './protocol';

const streams = new Set<symbol>();
const encoder = new TextEncoder();

// EventSource only receives an invalidation, never project data. A new request
// rechecks the viewer and reads the durable history from its saved cursor.
export async function portalEvents(request:Request,database:Pool,owner:Owner,project:string,authenticate=requireOwner) {
  await ownerTransaction(database,owner,client=>projectFor(client,owner,project));
  if (streams.size>=100) fail(503,'STREAM_CAPACITY','Live updates are busy. Retry shortly.');
  const token=Symbol();
  streams.add(token);
  const feed=watchChanges(database,`project:${project}`,request.signal);
  let cancelled=false;
  function close() {
    feed.close();
    streams.delete(token);
  }
  const stream=new ReadableStream<Uint8Array>({
    async start(controller) {
      const deadline=Date.now()+55000;
      try {
        controller.enqueue(encoder.encode('retry: 750\ndata: refresh\n\n'));
        while (!cancelled && !request.signal.aborted && Date.now()<deadline) {
          const changed=await feed.wait(Math.min(12000,deadline-Date.now()));
          if (cancelled || request.signal.aborted || (controller.desiredSize??0)<=0) break;
          const current=await authenticate(request);
          if (current.id!==owner.id || current.userId!==owner.userId) break;
          await ownerTransaction(database,current,client=>projectFor(client,current,project));
          if (cancelled || request.signal.aborted) break;
          controller.enqueue(encoder.encode(changed?'data: refresh\n\n':': heartbeat\n\n'));
        }
      } catch {
        // Close without diagnostics on session loss or a transient database failure.
      } finally {
        close();
        if (!cancelled) controller.close();
      }
    },
    cancel(){cancelled=true;close();},
  },{highWaterMark:3});
  return new Response(stream,{headers:{'Content-Type':'text/event-stream','Cache-Control':'private, no-store, no-transform','X-Accel-Buffering':'no'}});
}
