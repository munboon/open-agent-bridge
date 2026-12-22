import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const sources = {
  'bridge-mcp.mjs': () => readFile(resolve('scripts/bridge-mcp.mjs')),
  'mcp-protocol.mjs': () => readFile(resolve('scripts/mcp-protocol.mjs')),
  'mcp-tools.mjs': () => readFile(resolve('scripts/mcp-tools.mjs')),
  'mcp-http.mjs': () => readFile(resolve('scripts/mcp-http.mjs')),
  'central-mcp.mjs': () => readFile(resolve('scripts/central-mcp.mjs')),
  'bridge-events.mjs': () => readFile(resolve('scripts/bridge-events.mjs')),
  'bridge-t3.mjs': () => readFile(resolve('scripts/bridge-t3.mjs')),
  'bridge-client.mjs': () => readFile(resolve('scripts/bridge-client.mjs')),
};

type McpManifest = {
  version: 1;
  files: { name: string; bytes: number; sha256: string }[];
};

const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

export function mcpManifestBytes(manifest: McpManifest) {
  return JSON.stringify(manifest) + '\n';
}

export async function mcpDistribution() {
  const files = await Promise.all(Object.entries(sources).map(async ([name, read]) => {
    const bytes = await read();
    return { name, bytes: bytes.length, sha256: digest(bytes) };
  }));
  const manifest: McpManifest = { version: 1, files };
  const client_sha256 = files.find(({ name }) => name === 'bridge-client.mjs')!.sha256;
  return { sha256: digest(mcpManifestBytes(manifest)), manifest, client_sha256 };
}

export async function readMcpModule(name: string) {
  if (!Object.hasOwn(sources, name)) return undefined;
  return sources[name as keyof typeof sources]();
}
