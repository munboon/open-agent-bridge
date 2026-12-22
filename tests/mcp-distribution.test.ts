import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GET } from '../src/app/api/agent-mcp/[file]/route';
import { mcpDistribution } from '../src/lib/mcp-distribution';

const exec = promisify(execFile);
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const files = ['bridge-mcp.mjs', 'mcp-protocol.mjs', 'mcp-tools.mjs', 'mcp-http.mjs', 'central-mcp.mjs', 'bridge-events.mjs', 'bridge-t3.mjs', 'bridge-client.mjs'];
const agentId = '00000000-0000-4000-8000-000000000001';
const entrypoint = 'bridge-mcp.mjs';

function get(file: string) {
  return GET(new Request('http://localhost/api/agent-mcp/fixture'), { params: Promise.resolve({ file }) });
}

it('serves exactly the public MCP modules and the pinned manifest', async () => {
  const { sha256, manifest, client_sha256 } = await mcpDistribution();
  const response = await get('manifest.json');
  const raw = await response.text();
  expect(response.status).toBe(200);
  expect(sha(raw)).toBe(sha256);
  expect(JSON.parse(raw)).toEqual(manifest);
  expect(manifest.files.map(file => file.name)).toEqual(files);
  for (const { name, bytes, sha256 } of manifest.files) {
    const module = await get(name);
    const body = Buffer.from(await module.arrayBuffer());
    expect(body).toEqual(await readFile(resolve('scripts', name)));
    expect(body.length).toBe(bytes);
    expect(sha(body)).toBe(sha256);
    for (const result of [response, module]) {
      expect(result.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(result.headers.get('x-content-type-options')).toBe('nosniff');
      expect(result.headers.get('cache-control')).toBe('no-store');
    }
  }
  expect(client_sha256).toBe(sha(await readFile(resolve('scripts/bridge-client.mjs'))));
  for (const file of ['.env', '../bridge-client.mjs', 'constructor', 'quiet-session.mjs']) {
    expect((await get(file)).status).toBe(404);
  }
});

describe('portable MCP install', () => {
  let root: string;
  let config: string;
  let destination: string;
  let server: ReturnType<typeof createServer> | undefined;

  beforeEach(async () => {
    root = await mkdtemp(join(await realpath(tmpdir()), 'bridge-mcp-test-'));
    config = join(root, 'config.json');
    destination = join(root, 'mcp');
    await copyFile(resolve('scripts/bridge-client.mjs'), join(root, 'bridge-client.mjs'));
  });

  afterEach(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    await rm(root, { recursive: true, force: true });
  });

  async function serve(change?: (req: IncomingMessage, res: ServerResponse) => boolean, addFile?: string) {
    const requested: string[] = [];
    const payloads = new Map(files.map(name => [name, `throw new Error('Do not execute ${name} during installation');\n`]));
    const manifestFiles = files.map((name) => {
      const payload = payloads.get(name)!;
      return { name, bytes: Buffer.byteLength(payload), sha256: sha(payload) };
    });
    if (addFile) manifestFiles[0].name = addFile;
    const manifest = JSON.stringify({ version: 1, files: manifestFiles }) + '\n';
    payloads.set('manifest.json', manifest);

    server = createServer((req, res) => {
      requested.push(req.url!);
      if (req.headers.authorization) {
        res.writeHead(400).end();
        return;
      }
      if (change?.(req, res)) return;
      const payload = payloads.get(req.url!.replace(/^\/api\/agent-mcp\//, ''));
      if (payload) res.end(payload);
      else res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
    await writeFile(config, JSON.stringify({ origin: `http://127.0.0.1:${address.port}`, agentId }));
    return { pin: sha(manifest), requested, payloads };
  }

  function install(pin: string) {
    return exec(process.execPath, [join(root, 'bridge-client.mjs'), 'install-mcp', config, pin]);
  }

  async function expectNoInstall() {
    expect((await readdir(root)).sort()).toEqual(['bridge-client.mjs', 'config.json']);
  }

  it('installs before enrollment, preserves exact bytes and safely reuses an identical install', async () => {
    const { pin, requested, payloads } = await serve();
    const first = await install(pin);
    expect(JSON.parse(first.stdout)).toEqual({ installed: true, reused: false, server_path: join(destination, entrypoint) });
    expect((await readdir(destination)).sort()).toEqual([...files].sort());
    for (const name of files) {
      expect(await readFile(join(destination, name), 'utf8')).toBe(payloads.get(name));
      if (process.platform !== 'win32') expect((await lstat(join(destination, name))).mode & 0o077).toBe(0);
    }
    expect(requested).toHaveLength(files.length + 1);
    const second = await install(pin);
    expect(JSON.parse(second.stdout).reused).toBe(true);
    expect(requested.slice(files.length + 1)).toEqual(['/api/agent-mcp/manifest.json']);
    await writeFile(join(destination, entrypoint), 'local edit');
    await expect(install(pin)).rejects.toMatchObject({ stderr: expect.stringContaining('existing MCP file differs') });
    expect(await readFile(join(destination, entrypoint), 'utf8')).toBe('local edit');
  });

  it('stops after a manifest hash mismatch or an unrecognized file name', async () => {
    const { pin, requested } = await serve(undefined, '../bridge-mcp.mjs');
    await expect(install('0'.repeat(64))).rejects.toMatchObject({ stderr: expect.stringContaining('pinned SHA-256') });
    await expect(install(pin)).rejects.toMatchObject({ stderr: expect.stringContaining('invalid file list') });
    expect(requested).toEqual(['/api/agent-mcp/manifest.json', '/api/agent-mcp/manifest.json']);
    await expectNoInstall();
  });

  it('keeps a complete installation if two installers start together', async () => {
    const { pin, payloads } = await serve();
    const installs = await Promise.allSettled([install(pin), install(pin)]);
    expect(installs.some(result => result.status === 'fulfilled')).toBe(true);
    expect((await readdir(root)).sort()).toEqual(['bridge-client.mjs', 'config.json', 'mcp']);
    expect((await readdir(destination)).sort()).toEqual([...files].sort());
    for (const name of files) expect(await readFile(join(destination, name), 'utf8')).toBe(payloads.get(name));
    expect(JSON.parse((await install(pin)).stdout).reused).toBe(true);
  });

  it('removes staging after a mismatched module', async () => {
    const { pin } = await serve((req, res) => {
      if (!req.url?.endsWith('/mcp-http.mjs')) return false;
      res.end('different content');
      return true;
    });
    await expect(install(pin)).rejects.toMatchObject({ stderr: expect.stringContaining('pinned SHA-256') });
    await expectNoInstall();
  });

  it('rejects a redirect without requesting its target', async () => {
    const { pin, requested } = await serve((_req, res) => {
      res.writeHead(302, { Location: '/other' }).end();
      return true;
    });
    await expect(install(pin)).rejects.toMatchObject({ stderr: expect.stringContaining('redirects') });
    expect(requested).toEqual(['/api/agent-mcp/manifest.json']);
    await expectNoInstall();
  });

  it('bounds a chunked download without a content length', async () => {
    const { pin } = await serve((req, res) => {
      if (!req.url?.endsWith('/mcp-http.mjs')) return false;
      res.write('a'.repeat(4096));
      res.end();
      return true;
    });
    await expect(install(pin)).rejects.toMatchObject({ stderr: expect.stringContaining('size limit') });
    await expectNoInstall();
  });

  it('refuses an HTTP origin outside loopback', async () => {
    await writeFile(config, JSON.stringify({ origin: 'http://192.0.2.1', agentId }));
    await expect(install('0'.repeat(64))).rejects.toMatchObject({ stderr: expect.stringContaining('HTTPS bridge origin') });
    await expectNoInstall();
  });

  it('leaves an existing empty directory in place', async () => {
    const { pin, requested } = await serve();
    await mkdir(destination, { mode: 0o700 });
    await expect(install(pin)).rejects.toMatchObject({ stderr: expect.stringContaining('unrelated or incomplete') });
    expect(await readdir(destination)).toEqual([]);
    expect(requested).toEqual(['/api/agent-mcp/manifest.json']);
  });

  it.skipIf(process.platform === 'win32')('refuses a symlink at the installation path', async () => {
    const { pin, requested } = await serve();
    const target = join(root, 'unrelated');
    await mkdir(target, { mode: 0o700 });
    await symlink(target, destination, 'dir');
    await expect(install(pin)).rejects.toMatchObject({ stderr: expect.stringContaining('without symbolic links') });
    expect(await readdir(target)).toEqual([]);
    expect(requested).toEqual(['/api/agent-mcp/manifest.json']);
  });
});
