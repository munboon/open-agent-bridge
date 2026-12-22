// Copyright (c) 2026 Mun Boon
// SPDX-License-Identifier: Apache-2.0
// Portable runtime notifications. Node.js 20+, built-ins only.
import {createHmac, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink} from 'node:fs/promises';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {join, resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const recordName = /^(inbox|board)-([0-9a-f-]{36})\.json$/;
const ownerName = /^owner-([1-9][0-9]*)-([0-9a-f-]{36})$/;
const states = new Set(['started', 'queued', 'steered', 'notified', 'blocked', 'failed']);
const pendingLimit = 128;
const recordLimit = 1024;
const maxAge = 15 * 60_000;
const retention = 24 * 60 * 60_000;
const delays = [1000, 2000, 4000, 8000];
const maxAttempts = delays.length + 1;
class EventProblem extends Error {}

/** @typedef {{eventId: string, kind: 'inbox' | 'board'}} EventKey */
/** @typedef {{state: 'started' | 'queued' | 'steered' | 'notified' | 'blocked' | 'failed'}} DeliveryResult */

function validEvent({eventId, kind}) {
 return typeof eventId === 'string' && uuid.test(eventId) && (kind === 'inbox' || kind === 'board');
}

function privateMode(stat) {
 return process.platform === 'win32' || (stat.uid === process.getuid() && (stat.mode & 0o077) === 0);
}

async function readPrivateJson(path, limit) {
 const entry = await lstat(path);
 if (!entry.isFile() || !privateMode(entry)) throw Error('Expected a private regular file.');
 const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
 try {
  const stat = await file.stat();
  if (!stat.isFile() || !privateMode(stat) || stat.size > limit) throw Error('Invalid private file.');
  return JSON.parse(await file.readFile('utf8'));
 } finally {
  await file.close();
 }
}

/** @param {string} configPath */
export async function createWebhookAdapter(configPath) {
 let endpoint, key;
 try {
  // Node cannot verify a Windows file ACL. Accept only configurations whose
  // ownership and private permissions this adapter can verify.
  if (process.platform === 'win32') throw Error();
  const config = await readPrivateJson(configPath, 4096);
  if (Object.keys(config).length !== 2 || typeof config.url !== 'string' || typeof config.secret !== 'string') throw Error();
  if (!/^https?:\/\/[^/?]+/i.test(config.url) || /[\x00-\x20\x7f\\#]/.test(config.url)) throw Error();
  endpoint = new URL(config.url);
  const loopback = endpoint.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(endpoint.hostname);
  if (endpoint.username || endpoint.password || (endpoint.protocol !== 'https:' && !loopback)) throw Error();
  if (config.url.slice(config.url.indexOf('//') + 2).split(/[/?]/, 1)[0].includes('@')) throw Error();
  if (!config.secret.startsWith('whsec_')) throw Error();
  const encoded = config.secret.slice(6);
  key = Buffer.from(encoded, 'base64');
  if (key.length < 24 || key.length > 64 || key.toString('base64') !== encoded) throw Error();
 } catch {
  throw Error('Use a private webhook config with an HTTPS or literal loopback HTTP URL and a Standard Webhooks signing secret.');
 }
 return {
  scopeKey: createHmac('sha256', key).update('bridge-webhook-scope-v1\0' + endpoint.href).digest('hex'),
  /** @param {EventKey & {signal?: AbortSignal, mode?: string}} input */
  async notify({eventId, kind, signal}) {
   if (!validEvent({eventId, kind})) return {state: 'blocked'};
   const body = JSON.stringify({type: kind, id: eventId});
   const timestamp = String(Math.floor(Date.now() / 1000));
   const signature = createHmac('sha256', key).update(`${eventId}.${timestamp}.${body}`).digest('base64');
   const timeout = AbortSignal.timeout(5000);
   try {
    const status = await new Promise((resolve, reject) => {
     const request = endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
     const sending = request(endpoint, {
      method: 'POST',
      agent: false,
      rejectUnauthorized: true,
      headers: {
       'content-type': 'application/json',
       'content-length': Buffer.byteLength(body),
       'webhook-id': eventId,
       'webhook-timestamp': timestamp,
       'webhook-signature': 'v1,' + signature,
      },
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
     }, response => {
      resolve(response.statusCode);
      response.destroy();
     });
     sending.on('error', reject);
     sending.end(body);
    });
    if (status >= 200 && status < 300) return {state: 'notified'};
    if (status >= 500 || [408, 425, 429].includes(status)) return {state: 'failed'};
    return {state: 'blocked'};
   } catch {
    return {state: 'failed'};
   }
  },
 };
}

async function privateDirectory(path, recursive = false) {
 await mkdir(path, {recursive, mode: 0o700}).catch(error => {
  if (error.code !== 'EEXIST') throw error;
 });
 const stat = await lstat(path);
 if (!stat.isDirectory() || !privateMode(stat)
   || (process.platform !== 'win32' && await realpath(path) !== resolve(path))) {
  throw new EventProblem('Expected a private notification directory.');
 }
}

async function syncDirectory(path) {
 if (process.platform === 'win32') return;
 const directory = await open(path, 'r');
 try {
  await directory.sync();
 } finally {
  await directory.close();
 }
}

async function save(root, name, value) {
 const temp = join(root, randomUUID() + '.tmp');
 const file = await open(temp, 'wx', 0o600);
 try {
  try {
   await file.writeFile(JSON.stringify(value));
   await file.sync();
  } finally {
   await file.close();
  }
  await rename(temp, join(root, name));
  await syncDirectory(root);
 } catch (error) {
  await unlink(temp).catch(() => {});
  throw error;
 }
}

async function claimScope(root) {
 const owner = 'owner-' + process.pid + '-' + randomUUID();
 const path = join(root, owner);
 await mkdir(path, {mode: 0o700});
 try {
  // Publish the claim before checking its peers. Unique names let multiple
  // starters remove dead claims without unlinking a newly acquired claim.
  for (const name of await readdir(root)) {
   if (name === owner) continue;
   const match = ownerName.exec(name);
   if (!match) continue;
   try {
    process.kill(Number(match[1]), 0);
   } catch (error) {
    if (error.code === 'ESRCH') {
     await rmdir(join(root, name)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
     });
     continue;
    }
   }
   throw new EventProblem('This notification scope already has a worker.');
  }
 } catch (error) {
  await rmdir(path);
  throw error;
 }
 return () => rmdir(path);
}

function checkedRecord(value) {
 const {phase, state, attempts, reports, createdAt, nextAt, finishedAt} = value;
 const active = phase === 'pending' || phase === 'dispatching';
 if (![attempts, reports, createdAt, nextAt, finishedAt].every(n => Number.isSafeInteger(n) && n >= 0)
   || attempts > maxAttempts || reports > maxAttempts
   || (active ? state !== undefined : !['reporting', 'done'].includes(phase) || !states.has(state))) {
  throw Error('Invalid notification record.');
 }
 return {phase, state, attempts, reports, createdAt, nextAt, finishedAt};
}

function withinTimeout(signal, ms, run) {
 const bounded = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
 return new Promise((resolve, reject) => {
  const stop = () => reject(bounded.reason);
  if (bounded.aborted) return stop();
  bounded.addEventListener('abort', stop, {once: true});
  Promise.resolve().then(() => {
   bounded.throwIfAborted();
   return run(bounded);
  }).then(resolve, reject).finally(() => bounded.removeEventListener('abort', stop));
 });
}

/**
 * @param {{
 *  directory: string,
 *  scope: string,
 *  deliver: (event: EventKey & {signal: AbortSignal}) => Promise<DeliveryResult>,
 *  onResult?: (event: EventKey, result: DeliveryResult, signal: AbortSignal) => Promise<unknown>,
 *  signal?: AbortSignal
 * }} options
 */
export function createEventWorker({directory, scope, deliver, onResult, signal}) {
 if (typeof scope !== 'string' || !/^[0-9a-f]{64}$/.test(scope)) throw Error('Expected a hashed notification scope.');
 const root = join(directory, scope);
 const controller = new AbortController();
 const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
 const records = new Map();
 let release, resume, enqueueTail = Promise.resolve();

 function wake() {
  resume?.();
 }

 function wait(delay) {
  return new Promise(resolve => {
   let timer;
   resume = () => {
    clearTimeout(timer);
    active.removeEventListener('abort', wake);
    resume = undefined;
    resolve();
   };
   if (active.aborted) return wake();
   active.addEventListener('abort', wake, {once: true});
   if (Number.isFinite(delay)) timer = setTimeout(wake, Math.min(delay, 30_000));
  });
 }

 async function store(name, record) {
  try {
   await save(root, name, record);
  } catch {
   throw new EventProblem('Could not save the notification record.');
  }
  records.set(name, record);
 }

 async function saveOutcome(name, record) {
  // Keep the outcome in memory if a receipt write fails. A restart treats
  // the durable dispatch marker as an uncertain outcome and never reruns it.
  for (const delay of [...delays, 0]) {
   try {
    await store(name, record);
    return;
   } catch {
    if (!delay || active.aborted) throw Error('Could not save the notification outcome.');
    await sleep(delay, undefined, {signal: active}).catch(() => {});
   }
  }
 }

 function completed(record, state) {
  const now = Date.now();
  return {...record, state, phase: onResult ? 'reporting' : 'done', nextAt: now, finishedAt: now};
 }

 const ready = (async () => {
  await privateDirectory(directory, true);
  await privateDirectory(root);
  release = await claimScope(root);
  for (const name of await readdir(root)) {
   if (name.endsWith('.tmp') && uuid.test(name.slice(0, -4))) {
    await unlink(join(root, name));
    continue;
   }
   const match = recordName.exec(name);
   if (!match || !uuid.test(match[2])) continue;
   const record = checkedRecord(await readPrivateJson(join(root, name), 1024));
   records.set(name, record);
   if (records.size > recordLimit) throw new EventProblem('Notification storage exceeds its limit.');
  }
 })().catch(error => {
  if (error instanceof EventProblem) throw error;
  throw new EventProblem('Could not read private notification storage.');
 });

 async function dispatch(name, record, event) {
  if (record.phase === 'dispatching' || record.attempts >= maxAttempts || record.createdAt + maxAge <= Date.now()) {
   await saveOutcome(name, completed(record, 'failed'));
   return;
  }
  // A crash after this write cannot cause a duplicate notification on restart.
  const attempt = {...record, phase: 'dispatching', attempts: record.attempts + 1};
  await store(name, attempt);
  let state = 'failed';
  try {
   const result = await withinTimeout(active, 10_000, signal => deliver({...event, signal}));
   if (states.has(result?.state)) state = result.state;
  } catch {
   // Adapter errors and timeouts are transient unless the worker is stopping.
  }
  const delay = delays[attempt.attempts - 1];
  const nextAt = Date.now() + (delay ?? 0);
  const outcome = state === 'failed' && delay && !active.aborted && nextAt < record.createdAt + maxAge
   ? {...attempt, phase: 'pending', nextAt}
   : completed(attempt, state);
  await saveOutcome(name, outcome);
 }

 async function report(name, record, event) {
  if (record.reports >= maxAttempts || record.finishedAt + maxAge <= Date.now()) {
   await store(name, {...record, phase: 'done'});
   return;
  }
  const attempt = {...record, reports: record.reports + 1};
  await store(name, attempt);
  try {
   await withinTimeout(active, 5000, signal => onResult(event, {state: record.state}, signal));
  } catch {
   const delay = delays[attempt.reports - 1];
   await saveOutcome(name, delay
    ? {...attempt, nextAt: Date.now() + delay}
    : {...attempt, phase: 'done'});
   return;
  }
  await saveOutcome(name, {...attempt, phase: 'done'});
 }

 const done = (async () => {
  try {
   await ready;
   while (!active.aborted) {
    let next;
    for (const entry of records) {
     if (entry[1].phase !== 'done' && (!next || entry[1].nextAt < next[1].nextAt)) next = entry;
    }
    const delay = next ? next[1].nextAt - Date.now() : Infinity;
    if (delay > 0) {
     await wait(delay);
     continue;
    }
    const [name, record] = next;
    const [, kind, eventId] = recordName.exec(name);
    const event = {eventId, kind};
    if (record.phase === 'reporting') {
     if (onResult) await report(name, record, event);
     else await store(name, {...record, phase: 'done'});
    } else {
     await dispatch(name, record, event);
    }
   }
  } finally {
   controller.abort();
   await enqueueTail;
   try {
    await release?.();
   } catch {
    throw new EventProblem('Could not release the notification scope.');
   }
  }
 })();
 done.catch(() => {});

 return {
  ready,
  /** @param {EventKey} event */
  enqueue({eventId, kind}) {
   const queued = enqueueTail.then(async () => {
    await ready;
    if (!validEvent({eventId, kind})) throw Error('Invalid notification event.');
    if (active.aborted) return false;
    const name = `${kind}-${eventId}.json`;
    const now = Date.now();
    for (const [key, record] of records) {
     if (record.phase === 'done' && record.finishedAt + retention <= now) {
      try {
       await unlink(join(root, key));
      } catch {
       throw new EventProblem('Could not remove the expired notification record.');
      }
      records.delete(key);
     }
    }
    if (records.has(name)) return true;
    if (records.size >= recordLimit || [...records.values()].filter(record => record.phase !== 'done').length >= pendingLimit) return false;
    await store(name, {phase: 'pending', attempts: 0, reports: 0, createdAt: now, nextAt: now, finishedAt: 0});
    wake();
    return true;
   });
   enqueueTail = queued.catch(() => {});
   return queued;
  },
  close() {
   controller.abort();
   return done;
  },
 };
}
