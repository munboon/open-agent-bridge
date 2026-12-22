import { Client, type Pool } from 'pg';
import type { Transaction } from './db';

export async function signalProject(client:Transaction,project:string) {
  await client.query("SELECT pg_notify('bridge_changes',$1)",['project:'+project]);
}

export async function signalBoard(client:Transaction,project:string) {
  await client.query("SELECT pg_notify('bridge_changes',$1),pg_notify('bridge_changes',$2)",['project:'+project,'board:'+project]);
}

type Wake = () => void;

// LISTEN needs its own connection, never one checked out by a sleeping request.
// One connection serves all active inboxes and portal tabs on this database.
class ChangeFeed {
  private readonly channels = new Map<string, Set<Wake>>();
  private client?: Client;
  private retry?: NodeJS.Timeout;
  private idle?: NodeJS.Timeout;
  private health?: NodeJS.Timeout;
  ready = false;

  constructor(private readonly database: Pool) {}

  private connect() {
    if (this.client || this.retry || !this.channels.size) return;
    const options = this.database.options;
    const client = new Client({
      ...options, password: options.password,
      connectionTimeoutMillis: 3000, query_timeout: 3000, keepAlive:true,
      keepAliveInitialDelayMillis:5000, application_name: 'open-agent-bridge-changes',
    });
    this.client = client;
    const disconnected = () => {
      if (this.client !== client) return;
      const wasReady = this.ready;
      this.ready = false;
      clearInterval(this.health);
      this.client = undefined;
      void client.end().catch(() => {});
      if (wasReady) this.wakeAll();
      if (this.channels.size) this.retry = setTimeout(() => {
        this.retry = undefined;
        this.connect();
      }, 2000).unref();
    };
    client.on('error', disconnected);
    client.once('end', disconnected);
    client.on('notification', event => {
      if (event.channel !== 'bridge_changes' || !event.payload) return;
      this.channels.get(event.payload)?.forEach(wake => wake());
    });
    void client.connect().then(() => client.query('LISTEN bridge_changes')).then(() => {
      if (this.client !== client) return;
      this.ready = true;
      // One probe per connection, regardless of listener count. A reachable
      // server can still have lost the session that executed LISTEN.
      this.health = setInterval(() => {
        void client.query("SELECT 1 FROM pg_listening_channels() AS c WHERE c='bridge_changes'")
          .then(result => { if (!result.rowCount) disconnected(); }).catch(disconnected);
      }, 10000).unref();
      // A commit could have landed between the initial inbox read and LISTEN.
      this.wakeAll();
    }).catch(disconnected);
  }

  private wakeAll() {
    this.channels.forEach(subscribers => subscribers.forEach(wake => wake()));
  }

  subscribe(channel: string, wake: Wake) {
    clearTimeout(this.idle);
    const watchers = this.channels.get(channel) ?? new Set<Wake>();
    this.channels.set(channel, watchers);
    watchers.add(wake);
    this.connect();
    return () => {
      watchers.delete(wake);
      if (!watchers.size) this.channels.delete(channel);
      if (!this.channels.size) {
        clearTimeout(this.retry);
        this.retry = undefined;
        this.idle = setTimeout(() => {
          const client = this.client;
          this.ready = false;
          clearInterval(this.health);
          this.client = undefined;
          void client?.end().catch(() => {});
        }, 1500).unref();
      }
    };
  }
}

const feeds = new WeakMap<Pool, ChangeFeed>();

// Subscribe before reading. Coalesce bursts and remember signals received during
// a database transaction, so the next wait cannot miss an already committed row.
export function watchChanges(database: Pool, channel: `agent:${string}` | `project:${string}`, signal: AbortSignal, boardProject?:string) {
  let feed = feeds.get(database);
  if (!feed) {
    feed = new ChangeFeed(database);
    feeds.set(database, feed);
  }
  let pending = false;
  let closed = false;
  let finish: ((changed: boolean) => void) | undefined;
  let checkBoard = !!boardProject;
  function wake() {
    if (finish) finish(true);
    else pending = true;
  }
  const unsubscribe = feed.subscribe(channel, wake);
  const leaveBoard = boardProject ? feed.subscribe('board:'+boardProject, () => {
    checkBoard = true;
    wake();
  }) : undefined;
  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    unsubscribe();
    leaveBoard?.();
    finish?.(false);
  }
  signal.addEventListener('abort', close, {once:true});
  if (signal.aborted) close();
  return {
    close, wake,
    takeBoardChange() {
      const changed = checkBoard || (!!boardProject && !feed.ready);
      checkBoard = false;
      return changed;
    },
    wait(milliseconds: number): Promise<boolean> {
      if (closed || milliseconds<=0) return Promise.resolve(false);
      if (pending) {
        pending = false;
        return Promise.resolve(true);
      }
      return new Promise(resolve => {
        // Stay responsive while LISTEN is unavailable. A ready connection
        // wakes immediately on a commit, with a slower safety read for gaps.
        const timer = setTimeout(() => finish?.(!feed.ready), feed.ready ? milliseconds : Math.min(1000,milliseconds));
        finish = changed => {
          clearTimeout(timer);
          finish = undefined;
          resolve(changed);
        };
      });
    },
  };
}
