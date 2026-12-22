import {administratorOperation} from '@/lib/administrator-service';
import {issueEnrollment} from '@/lib/agent-enrollment';
import { portalEvents } from '@/lib/portal-events';
import { pool } from '@/lib/db';
import { requireOwner, OwnerAuthError } from '@/lib/owner';
import { adminOperation, ownerTransaction, projectFor } from '@/lib/admin-service';
import { provisionProject } from '@/lib/project-kit';
import { uuid } from '@/lib/protocol';
import { errorResponse, BridgeError, json, readBody } from '@/lib/protocol';
export const runtime='nodejs';
export const dynamic='force-dynamic';
async function handle(request:Request):Promise<Response> {
  try {
    const owner=await requireOwner(request);
    const path=new URL(request.url).pathname.replace(/^\/api\/admin\/?/,'').split('/').filter(Boolean);
    if(request.method==='GET'&&path.length===3&&path[0]==='projects'&&path[2]==='live')
      return await portalEvents(request,pool,owner,uuid.parse(path[1]));
    const body=request.method==='POST'?await readBody(request):null;
    if(path[0]==='administrators'||path[0]==='account')return json(await administratorOperation(pool,owner,request.method,path,body));
    if(request.method==='POST'&&path.length===5&&path[0]==='projects'&&path[2]==='agents'&&path[4]==='enrollment')return json(await ownerTransaction(pool,owner,async client=>{await projectFor(client,owner,uuid.parse(path[1]));return issueEnrollment(client,owner,uuid.parse(path[1]),uuid.parse(path[3]),body);}));
    if(request.method==='POST'&&path.join('/')==='projects/provision') {
      return json(await provisionProject(pool,owner,body,request.headers.get('Idempotency-Key')),201);
    }
    return json(await adminOperation(pool,owner,request.method,path,body,{key:request.headers.get('Idempotency-Key'),query:new URL(request.url).searchParams}));
  } catch(error) {
    if(error instanceof OwnerAuthError) return errorResponse(new BridgeError(error.status,error.code,'Owner authorization required.'));
    return errorResponse(error);
  }
}
export const GET=handle;
export const POST=handle;
