import { pool } from '@/lib/db';
import { handleCentralMcp } from '@/lib/central-mcp';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = (request: Request) => handleCentralMcp(request, pool);
export const GET = POST;
export const DELETE = POST;
export const HEAD = POST;
export const OPTIONS = POST;
