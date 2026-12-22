import {generateKeyPairSync} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {mkdtemp, readFile, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough, Writable} from 'node:stream';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {clientProblem, connectionModes, listen, request} from '../scripts/bridge-client.mjs';

const childProcess = vi.hoisted(() => ({execFile: vi.fn(), spawn: vi.fn()}));
vi.mock('node:child_process', async (original) => ({
 ...await original<typeof import('node:child_process')>(),
 ...childProcess,
}));

const origin = 'https://bridge.example.test';
const token = 'synthetic-bearer-value';
const session = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const boardId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const privateResponse = 'synthetic private response';
const capabilities = {message_transports: ['websocket', 'sse', 'long_poll', 'short_poll'], board_events: true};
const fetch = vi.fn();
const cleanups: (() => Promise<unknown>)[] = [];

type Options = {env?: NodeJS.ProcessEnv; signal?: AbortSignal; shell?: boolean; stdio?: string[]};
type CurlCall = {program: string; args: string[]; options: Options; input: Map<string, string[]>};

function identity() {
 const {privateKey} = generateKeyPairSync('ed25519');
 return {origin, token, session, privateKey, device:{os:'darwin',machine:'a'.repeat(64),installation:id}};
}

function readCurlConfig(text: string) {
 const table = new Map<string, string[]>();
 for (const line of text.trimEnd().split('\n')) {
  const separator = line.indexOf(' = ');
  const name = line.slice(0, separator);
  const value = JSON.parse(line.slice(separator + 3));
  table.set(name, [...(table.get(name) ?? []), value]);
 }
 return table;
}

function curlInput(done: (table: Map<string, string[]>) => void) {
 let input = '';
 const stdin = new Writable({
  write(chunk, _encoding, callback) {
   input += chunk.toString('utf8');
   callback();
  },
 });
 stdin.once('finish', () => done(readCurlConfig(input)));
 return stdin;
}

function mockRequests(reply: (url: string) => {status: number; body: string} | Error) {
 const calls: CurlCall[] = [];
 childProcess.execFile.mockImplementation((program, args, options, done) => ({
  stdin: curlInput(input => {
   calls.push({program, args, options, input});
   const response = reply(input.get('url')![0]);
   if (response instanceof Error) {
    done(response, Buffer.alloc(0), Buffer.from(privateResponse));
    return;
   }
   done(null, Buffer.from(response.body + '\n' + response.status), Buffer.alloc(0));
  }),
 }));
 return calls;
}

class CurlStream extends EventEmitter {
 stdout = new PassThrough();
 exitCode: number | null = null;
 killed = false;
 stdin: Writable;
 kill = vi.fn(() => {
  this.killed = true;
  this.exit();
  return true;
 });

 constructor(done: (table: Map<string, string[]>) => void) {
  super();
  this.stdin = curlInput(done);
 }

 exit(code?: number) {
  this.exitCode = code ?? null;
  this.stdout.end();
  this.emit('close', this.exitCode);
 }
}

function mockStreams(send: (child: CurlStream, attempt: number) => void | Promise<void>) {
 const calls: (CurlCall & {child: CurlStream})[] = [];
 childProcess.spawn.mockImplementation((program, args, options) => {
  const child = new CurlStream(input => {
   calls.push({program, args, options, input, child});
   void send(child, calls.length);
  });
  const abort = () => child.kill();
  options.signal?.addEventListener('abort', abort, {once: true});
  child.once('close', () => options.signal?.removeEventListener('abort', abort));
  return child;
 });
 return calls;
}

function expectSafeCommand(call: CurlCall) {
 expect(call.program).toBe('/usr/bin/curl');
 expect(call.args[0]).toBe('-q');
 expect(call.args).toEqual(expect.arrayContaining(['--proto', '=https']));
 expect(call.args.slice(-2)).toEqual(['--config', '-']);
 expect(call.args.some(arg => /^(?:-L|-k|--location(?:-trusted)?|--insecure)$/.test(arg))).toBe(false);
 expect(call.options.shell).toBeFalsy();
 expect(call.options.env?.PATH).toBe('/usr/bin:/bin');
 expect(call.options.env?.HTTPS_PROXY).toBeUndefined();
 const visibleProcessData = JSON.stringify([call.program, call.args, call.options.env]);
 for (const value of [token, session, origin, privateResponse, 'Authorization', 'X-Bridge-Proof']) {
  expect(visibleProcessData).not.toContain(value);
 }
 expect(call.input.get('header')).toEqual(expect.arrayContaining([
  'Authorization: Bearer ' + token,
  'X-Bridge-Session: ' + session,
  expect.stringMatching(/^X-Bridge-Proof: [A-Za-z0-9_-]+$/),
 ]));
}

async function runListener({mode = 'auto', onDelivery}: {mode?: string; onDelivery?: (root: string) => Promise<void>} = {}) {
 const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-system-curl-')));
 const controller = new AbortController();
 const log = vi.fn();
 const delivered = vi.fn(async () => {
  try {
   await onDelivery?.(root);
  } finally {
   controller.abort();
  }
 });
 const ready = vi.fn();
 const result = listen('fixture-config', {mode, interval: 5, thread: undefined, events: undefined}, {
  identity: {root, config: identity()},
  signal: controller.signal,
  delivered,
  log,
  ready,
 });
 cleanups.push(async () => {
  controller.abort();
  await result.catch(() => {});
  await rm(root, {recursive: true, force: true});
 });
 return {root, result, delivered, log, ready};
}

function json(value: unknown, status = 200) {
 return {status, body: JSON.stringify(value)};
}

beforeEach(() => {
 vi.stubEnv('OAB_TRANSPORT', 'system-curl');
 vi.stubEnv('HTTPS_PROXY', 'http://proxy.example.test');
 vi.stubGlobal('fetch', fetch);
 fetch.mockRejectedValue(new Error('Unexpected native network request'));
});

afterEach(async () => {
 for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
 vi.unstubAllEnvs();
 vi.unstubAllGlobals();
 vi.resetAllMocks();
});

describe.skipIf(!['darwin', 'linux'].includes(process.platform))('system curl transport', () => {
 it('keeps native requests and WebSocket preference unless explicitly enabled', async () => {
  vi.stubEnv('OAB_TRANSPORT', undefined);
  fetch.mockResolvedValueOnce(new Response(JSON.stringify({ok: true})));
  await expect(request(identity(), 'GET', 'bootstrap', undefined, '', undefined)).resolves.toEqual({ok: true});
  expect(fetch).toHaveBeenCalledWith(origin + '/api/v1/bootstrap', expect.objectContaining({redirect: 'error'}));
  expect(childProcess.execFile).not.toHaveBeenCalled();
  expect(connectionModes(capabilities, 'auto', true)).toEqual(['websocket', 'sse', 'poll', 'short']);

  vi.stubEnv('OAB_TRANSPORT', 'system-curl');
  expect(connectionModes(capabilities, 'auto', true)).toEqual(['sse', 'poll', 'short']);
  expect(() => connectionModes(capabilities, 'websocket', true)).toThrow('system curl');
 });

 it('sends signed headers, custom CA and exact JSON bytes through stdin', async () => {
  const calls = mockRequests(() => json({ok: true}));
  const caPath = '/tmp/synthetic ca.pem';
  const key = 'synthetic-operation-key';
  const body = {content: privateResponse + '\n"quoted" \\ text with café'};
  vi.stubEnv('NODE_EXTRA_CA_CERTS', caPath);
  await expect(request(identity(), 'POST', 'messages', body, key, undefined)).resolves.toEqual({ok: true});
  expect(fetch).not.toHaveBeenCalled();
  expect(calls).toHaveLength(1);
  const call = calls[0];
  expectSafeCommand(call);
  expect(call.input.get('url')).toEqual([origin + '/api/v1/messages']);
  expect(call.input.get('request')).toEqual(['POST']);
  expect(call.input.get('cacert')).toEqual([caPath]);
  expect(call.input.get('header')).toContain('Idempotency-Key: ' + key);
  expect(call.input.get('data-binary')).toEqual([JSON.stringify(body)]);
  expect(JSON.stringify([call.args, call.options.env])).not.toContain(caPath);
  expect(JSON.stringify([call.args, call.options.env])).not.toContain(key);
 });

 it('refuses HTTP before launch and denies a redirect without exposing its body', async () => {
  const calls = mockRequests(() => json({message: privateResponse}, 302));
  await expect(request({...identity(), origin: 'http://127.0.0.1:3456'}, 'GET', 'bootstrap', undefined, '', undefined))
   .rejects.toThrow('requires HTTPS');
  expect(calls).toHaveLength(0);
  await expect(request(identity(), 'GET', 'bootstrap', undefined, '', undefined))
   .rejects.toThrow('rejected a redirect');
  expect(calls).toHaveLength(1);
  expectSafeCommand(calls[0]);
 });

 it('uses fixed diagnostics for curl process failures and bridge auth errors', async () => {
  mockRequests(() => Error(privateResponse));
  const failure = await request(identity(), 'GET', 'bootstrap', undefined, '', undefined).catch(error => error);
  expect(failure.message).not.toContain(privateResponse);
  expect(clientProblem(failure)).toContain('System HTTPS request failed');

  mockRequests(() => json({code: 'SESSION_CONFLICT', message: privateResponse}, 409));
  const conflict = await request(identity(), 'GET', 'bootstrap', undefined, '', undefined).catch(error => error);
  expect(conflict).toMatchObject({status: 409, bridgeCode: 'SESSION_CONFLICT'});
  expect(conflict.message).not.toContain(privateResponse);
  expect(clientProblem(conflict)).toContain('Use the saved session or ask the owner for a replacement setup prompt.');
  expect(clientProblem(conflict)).not.toContain(privateResponse);
 });

 it('stops long polling on a plain-text HTTP auth error', async () => {
  const requests = mockRequests(url => url.endsWith('/bootstrap')
   ? json({capabilities})
   : {status: 401, body: privateResponse});
  const listener = await runListener({mode: 'poll'});
  const error = await listener.result.catch(error => error);
  expect(error).toMatchObject({status: 401});
  expect(error.message).not.toContain(privateResponse);
  expect(clientProblem(error)).toContain('Bridge request failed (HTTP 401)');
  expect(clientProblem(error)).not.toContain(privateResponse);
  expect(requests).toHaveLength(2);
  expect(listener.delivered).not.toHaveBeenCalled();
 });

 it('delivers fragmented SSE before stream close and removes the listener state on stop', async () => {
  const requests = mockRequests(() => json({capabilities}));
  const message = {id, content: 'synthetic café'};
  const frame = Buffer.from(': keepalive\r\n\r\nevent: messages\r\ndata: '
   + JSON.stringify({messages: [message], board_post_id: boardId}) + '\r\n\r\n');
  const utf8Split = frame.indexOf('café') + Buffer.byteLength('caf') + 1;
  const streams = mockStreams(async child => {
   for (const chunk of [
    Buffer.from('HTTP/2 200\r\ncontent-type: text/event-'),
    Buffer.from('stream; charset=utf-8\r\n\r'),
    Buffer.concat([Buffer.from('\n'), frame.subarray(0, utf8Split)]),
    frame.subarray(utf8Split, -1),
    frame.subarray(-1),
   ]) {
    child.stdout.write(chunk);
    await nextTurn();
   }
  });
  let atDelivery: {stored: unknown; index: unknown; streamOpen: boolean} | undefined;
  const listener = await runListener({onDelivery: async root => {
   atDelivery = {
    stored: JSON.parse(await readFile(join(root, 'inbox', id + '.json'), 'utf8')),
    index: JSON.parse(await readFile(join(root, 'listener-inbox.json'), 'utf8')),
    streamOpen: streams[0].child.exitCode === null && !streams[0].child.killed,
   };
  }});
  await expect(listener.result).resolves.toEqual({stopped: true});
  expect(listener.ready).toHaveBeenCalledWith('sse');
  expect(listener.delivered).toHaveBeenCalledWith([id], boardId);
  expect(atDelivery).toEqual({stored: expect.objectContaining(message), index: expect.objectContaining({ids: [id]}), streamOpen: true});
  expect(requests.map(call => call.input.get('url'))).toEqual([[origin + '/api/v1/bootstrap']]);
  expect(streams).toHaveLength(1);
  expectSafeCommand(streams[0]);
  expect(streams[0].options.stdio).toEqual(['pipe', 'pipe', 'ignore']);
  expect(streams[0].input.get('url')).toEqual([origin + '/api/v1/events']);
  expect(streams[0].child.kill).toHaveBeenCalledOnce();
  expect(JSON.stringify(listener.log.mock.calls)).not.toContain(message.content);
  await expect(readFile(join(listener.root, 'listener-inbox.json'))).rejects.toHaveProperty('code', 'ENOENT');
  await expect(readFile(join(listener.root, 'listener.lock', 'owner.json'))).rejects.toHaveProperty('code', 'ENOENT');
 });

 it('stops on an SSE access error without delivering or falling back', async () => {
  const requests = mockRequests(() => json({capabilities}));
  const streams = mockStreams(child => {
   child.stdout.write('HTTP/2 403\r\nContent-Type: application/json\r\n\r\n' + privateResponse);
  });
  const listener = await runListener();
  const error = await listener.result.catch(error => error);
  expect(error).toMatchObject({status: 403});
  expect(clientProblem(error)).toContain('Access blocked');
  expect(clientProblem(error)).not.toContain(privateResponse);
  expect(listener.delivered).not.toHaveBeenCalled();
  expect(requests).toHaveLength(1);
  expect(streams).toHaveLength(1);
  expect(streams[0].child.kill).toHaveBeenCalledOnce();
 });

 it('switches to long polling after one intercepted SSE request', async () => {
  const requests = mockRequests(url => url.endsWith('/bootstrap')
   ? json({capabilities})
   : json({messages: [{id, content: privateResponse}]}));
  const streams = mockStreams(child => {
   child.stdout.write('HTTP/2 200\r\nContent-Type: text/html\r\n\r\n' + privateResponse);
   child.exit(0);
  });
  const listener = await runListener();
  await expect(listener.result).resolves.toEqual({stopped: true});
  expect(streams).toHaveLength(1);
  expect(listener.ready.mock.calls).toEqual([['sse'],['poll']]);
  expect(requests.map(call => call.input.get('url'))).toEqual([
   [origin + '/api/v1/bootstrap'],
   [origin + '/api/v1/inbox?wait_seconds=20&limit=100&board_since=none'],
  ]);
  expect(listener.delivered).toHaveBeenCalledWith([id], undefined);
  expect(listener.log).toHaveBeenCalledWith('Bridge listener fallback: poll');
  expect(JSON.stringify(listener.log.mock.calls)).not.toContain(privateResponse);
 });
});
