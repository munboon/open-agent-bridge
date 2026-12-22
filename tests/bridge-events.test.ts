import {createHmac, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile} from 'node:fs/promises';
import {createServer, type IncomingMessage, type ServerResponse} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {createEventWorker, createWebhookAdapter} from '../scripts/bridge-events.mjs';

const cleanups: (() => Promise<unknown>)[] = [];
const scope = 'a'.repeat(64);
const event = {eventId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'inbox'} as const;
const board = {eventId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', kind: 'board'} as const;
const key = Buffer.alloc(32, 17);
const testSecret = 'whsec_' + key.toString('base64');

afterEach(async () => {
 for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function privateTemp() {
 const path = await mkdtemp(join(tmpdir(), 'bridge-events-'));
 cleanups.push(() => rm(path, {recursive: true, force: true}));
 return path;
}

async function receiver(handler: (req: IncomingMessage, res: ServerResponse) => void) {
 const server = createServer(handler);
 server.listen(0, '127.0.0.1');
 await once(server, 'listening');
 const address = server.address();
 if (!address || typeof address === 'string') throw Error('Expected loopback socket.');
 cleanups.push(() => new Promise(resolve => server.close(resolve)));
 return 'http://127.0.0.1:' + address.port;
}

it.skipIf(process.platform === 'win32')('signs only the event type and UUID and uses the exact configured endpoint', async () => {
 const seen: {path: string | undefined; method: string | undefined; headers: IncomingMessage['headers']; body: string}[] = [];
 const origin = await receiver((req, res) => {
  let body = '';
  req.setEncoding('utf8').on('data', chunk => {body += chunk;});
  req.on('end', () => {
   seen.push({path: req.url, method: req.method, headers: req.headers, body});
   res.writeHead(seen.length === 1 ? 503 : 204).end();
  });
 });
 const config = join(await privateTemp(), 'hook.json');
 await writeFile(config, JSON.stringify({url: origin + '/notify?route=one', secret: testSecret}), {mode: 0o600});
 const adapter = await createWebhookAdapter(config);
 expect(adapter.scopeKey).toMatch(/^[a-f0-9]{64}$/);
 expect((await createWebhookAdapter(config)).scopeKey).toBe(adapter.scopeKey);
 const signal = new AbortController().signal;
 const input = {...event, mode: 'notify', signal, content: 'synthetic private text', localPath: '/synthetic'};
 expect(await adapter.notify(input)).toEqual({state: 'failed'});
 expect(await adapter.notify(input)).toEqual({state: 'notified'});
 expect(seen).toHaveLength(2);
 for (const request of seen) {
  expect(request.path).toBe('/notify?route=one');
  expect(request.method).toBe('POST');
  expect(request.body).toBe(JSON.stringify({type: event.kind, id: event.eventId}));
  const timestamp = request.headers['webhook-timestamp'];
  expect(Math.abs(Number(timestamp) - Math.floor(Date.now() / 1000))).toBeLessThan(5);
  expect(request.headers['webhook-id']).toBe(event.eventId);
  expect(request.headers['webhook-signature']).toBe('v1,' + createHmac('sha256', key)
   .update(event.eventId + '.' + timestamp + '.' + request.body).digest('base64'));
  expect(request.headers.authorization).toBeUndefined();
 }
 await writeFile(config, JSON.stringify({url: origin + '/notify?route=two', secret: testSecret}));
 expect((await createWebhookAdapter(config)).scopeKey).not.toBe(adapter.scopeKey);
});

it.skipIf(process.platform === 'win32')('blocks redirects and refuses unsafe webhook endpoints and config files', async () => {
 const requests: (string | undefined)[] = [];
 const origin = await receiver((req, res) => {
  requests.push(req.url);
  res.writeHead(302, {location: '/other'}).end();
 });
 const path = await privateTemp();
 const config = join(path, 'hook.json');
 await writeFile(config, JSON.stringify({url: origin + '/redirect', secret: testSecret}), {mode: 0o600});
 const adapter = await createWebhookAdapter(config);
 const signal = new AbortController().signal;
 expect(await adapter.notify({...board, signal})).toEqual({state: 'blocked'});
 expect(await adapter.notify({...board, eventId: 'private information', signal})).toEqual({state: 'blocked'});
 expect(requests).toEqual(['/redirect']);
 await symlink(config, join(path, 'alias.json'));
 await expect(createWebhookAdapter(join(path, 'alias.json'))).rejects.toThrow('private webhook config');
 await chmod(config, 0o644);
 await expect(createWebhookAdapter(config)).rejects.toThrow('private webhook config');
 await chmod(config, 0o600);
 for (const url of ['http://example.invalid/hook', 'file:///tmp/test', 'https://user@example.invalid/', origin + '/#fragment', 'https://@example.invalid']) {
  await writeFile(config, JSON.stringify({url, secret: testSecret}));
  await expect(createWebhookAdapter(config)).rejects.toThrow('private webhook config');
 }
});

it('persists before dispatch and recovers failed work without repeating completed events', async () => {
 const directory = await privateTemp();
 const record = join(directory, scope, 'inbox-' + event.eventId + '.json');
 const deliver = vi.fn(async () => {
  const saved = JSON.parse(await readFile(record, 'utf8'));
  expect(saved.phase).toBe('dispatching');
  expect(saved.attempts).toBeLessThan(3);
  return {state: saved.attempts === 1 ? 'failed' as const : 'notified' as const};
 });
 const onResult = vi.fn(async () => {});
 const first = createEventWorker({directory, scope, deliver, onResult, signal: undefined});
 cleanups.push(() => first.close());
 expect(await Promise.all([first.enqueue(event), first.enqueue(event)])).toEqual([true, true]);
 await expect.poll(async () => JSON.parse(await readFile(record, 'utf8')).attempts, {timeout: 700}).toBe(1);
 await expect.poll(async () => JSON.parse(await readFile(record, 'utf8')).phase, {timeout: 700}).toBe('pending');
 await first.close();
 expect(onResult).not.toHaveBeenCalled();

 const second = createEventWorker({directory, scope, deliver, onResult, signal: undefined});
 cleanups.push(() => second.close());
 await expect.poll(() => onResult.mock.calls.length, {timeout: 2500}).toBe(1);
 expect(onResult).toHaveBeenCalledWith(event, {state: 'notified'}, expect.any(AbortSignal));
 expect(deliver).toHaveBeenCalledTimes(2);
 await second.close();
 const third = createEventWorker({directory, scope, deliver, onResult, signal: undefined});
 cleanups.push(() => third.close());
 expect(await third.enqueue(event)).toBe(true);
 expect(deliver).toHaveBeenCalledTimes(2);
});

it('recovers interruption and stale jobs without dispatch and retries failed receipts separately', async () => {
 const directory = await privateTemp();
 const root = join(directory, scope);
 await mkdir(root, {mode: 0o700});
 const interrupted = join(root, 'inbox-' + event.eventId + '.json');
 const stale = join(root, 'board-' + board.eventId + '.json');
 const now = Date.now();
 const saved = {phase: 'dispatching', attempts: 1, reports: 0, createdAt: now, nextAt: now, finishedAt: 0};
 await writeFile(interrupted, JSON.stringify(saved), {mode: 0o600});
 await writeFile(stale, JSON.stringify({...saved, phase: 'pending', attempts: 0, createdAt: now - 901_000}), {mode: 0o600});
 const deliver = vi.fn(async () => ({state: 'started'} as const));
 let inboxReceipts = 0;
 const onResult = vi.fn(async (item: {eventId: string}) => {
  if (item.eventId === event.eventId && ++inboxReceipts === 1) throw Error('Receipt unavailable.');
 });
 const worker = createEventWorker({directory, scope, deliver, onResult, signal: undefined});
 cleanups.push(() => worker.close());
 await expect.poll(() => onResult.mock.calls.length, {timeout: 2500}).toBe(3);
 expect(inboxReceipts).toBe(2);
 expect(onResult).toHaveBeenCalledWith(event, {state: 'failed'}, expect.any(AbortSignal));
 expect(onResult).toHaveBeenCalledWith(board, {state: 'failed'}, expect.any(AbortSignal));
 expect(deliver).not.toHaveBeenCalled();
});

it('retains an accepted outcome when saving the receipt fails', async () => {
 const directory = await privateTemp();
 const root = join(directory, scope);
 const hidden = join(directory, 'interrupted-write');
 const deliver = vi.fn(async () => {
  await rename(root, hidden);
  setTimeout(() => {void rename(hidden, root);}, 100);
  return {state: 'queued'} as const;
 });
 const onResult = vi.fn(async () => {});
 const worker = createEventWorker({directory, scope, deliver, onResult, signal: undefined});
 cleanups.push(() => worker.close());
 expect(await worker.enqueue(event)).toBe(true);
 await expect.poll(() => onResult.mock.calls.length, {timeout: 2500}).toBe(1);
 expect(onResult).toHaveBeenCalledWith(event, {state: 'queued'}, expect.any(AbortSignal));
 expect(deliver).toHaveBeenCalledTimes(1);
});

it('allows only one worker per scope and deduplicates pending events at the queue limit', async () => {
 const directory = await privateTemp();
 const controller = new AbortController();
 const deliver = vi.fn(async ({signal}: {signal: AbortSignal}) => {
  await once(signal, 'abort');
  return {state: 'failed'} as const;
 });
 const worker = createEventWorker({directory, scope, deliver, onResult: undefined, signal: controller.signal});
 cleanups.push(() => worker.close());
 await worker.ready;
 const second = createEventWorker({directory, scope, deliver, onResult: undefined, signal: undefined});
 await expect(second.ready).rejects.toThrow('already has a worker');
 await expect(second.close()).rejects.toThrow('already has a worker');
 const events = [event, ...Array.from({length: 127}, () => ({eventId: randomUUID(), kind: 'inbox'} as const))];
 expect((await Promise.all(events.map(entry => worker.enqueue(entry)))).every(Boolean)).toBe(true);
 expect(await worker.enqueue(event)).toBe(true);
 expect(await worker.enqueue(board)).toBe(false);
 controller.abort();
 await worker.close();
 expect(await worker.enqueue(event)).toBe(false);
});
