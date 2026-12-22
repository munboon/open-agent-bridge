import { mcpDistribution, mcpManifestBytes, readMcpModule } from '../../../../lib/mcp-distribution';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const headers = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

export async function GET(_request: Request, context: { params: Promise<{ file: string }> }) {
  const { file } = await context.params;
  if (file === 'manifest.json') {
    const { manifest } = await mcpDistribution();
    return new Response(mcpManifestBytes(manifest), { headers });
  }

  const bytes = await readMcpModule(file);
  if (!bytes) return new Response('Not found\n', { status: 404, headers });
  return new Response(new Uint8Array(bytes), {
    headers: { ...headers, 'Content-Disposition': `attachment; filename="${file}"` },
  });
}
