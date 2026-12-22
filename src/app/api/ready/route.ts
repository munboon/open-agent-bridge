import { pool, transaction } from '../../../lib/db';
import { validateOwnerAuthConfig } from '../../../lib/owner-auth';

export const dynamic = 'force-dynamic';

const requiredMigrations = [
  '001-bridge.sql',
  '002-transfers.sql',
  '003-recovery.sql',
  '004-retention.sql',
  '005-transfer-attempts.sql',
  '006-owner-conversations.sql',
  '007-project-pairing.sql',
  '008-pending-agent-config.sql',
  '009-host-metrics.sql',
  '010-pairing-preferences.sql',
  '011-agent-chat-display.sql',
  '012-agent-work-instructions.sql',
  '013-message-retrieval.sql',
  '014-portable-agents-packages.sql',
  '015-agent-templates.sql',
  '016-one-gib-packages.sql',
  '017-agent-descriptions.sql',
  '018-portal-addresses.sql',
  '019-agent-appearance.sql',
  '020-administrators.sql',
  '021-device-binding.sql',
  '022-agent-contact.sql',
  '023-unlimited-agent-access.sql',
  '024-project-board.sql',
  '025-board-owner-reads.sql',
  '026-workflow-reports.sql',
  '027-live-conversations.sql',
  '028-discussion-skips.sql',
  '029-live-agent-events.sql',
  '030-agent-runtime.sql',
  '031-workflows.sql',
  '032-owner-decisions.sql',
  '033-file-key-replacement.sql',
  'owner-auth.sql',
];

export async function GET() {
  try {
    validateOwnerAuthConfig({secret:process.env.BETTER_AUTH_SECRET??'',baseURL:process.env.BETTER_AUTH_URL??'',production:process.env.NODE_ENV==='production'});
    const envelope=process.env.BRIDGE_ENVELOPE_KEY??'';
    if(!/^[A-Za-z0-9+/]{43}=$/.test(envelope)||Buffer.from(envelope,'base64').length!==32)throw Error('Configuration unavailable');
    const ready=await transaction(pool,async client=> {
      const result=await client.query('SELECT name FROM bridge_migrations WHERE name=ANY($1::text[])',[requiredMigrations]);
      return result.rowCount===requiredMigrations.length;
    });
    return Response.json({ready},{status:ready?200:503,headers:{'Cache-Control':'no-store'}});
  }catch {
    return Response.json({ready:false},{status:503,headers:{'Cache-Control':'no-store'}});
  }
}
