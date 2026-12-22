import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requestDeadlineMs, startMcpHttp } from "../scripts/mcp-http.mjs";

const protocolVersion = "2025-11-25";
const eventUri = "bridge://events";
const jsonAccept = "application/json, text/event-stream";
const serverOptions = {
  tools: [{ name: "status", inputSchema: { type: "object", additionalProperties: false } }],
  call: async () => ({ ready: true }),
  resources: [{ uri: eventUri, name: "events", mimeType: "application/json" }],
  readResource: async () => ({ pending: false }),
};

describe.skipIf(process.platform === "win32")("portable MCP HTTP", () => {
  let directory: string;
  let configPath: string;
  let token: string;
  let gateway: Awaited<ReturnType<typeof startMcpHttp>> | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "bridge-mcp-http-"));
    configPath = join(directory, "http.json");
    token = randomBytes(32).toString("base64url");
    await writeFile(join(directory, "token"), token + "\n", { mode: 0o600 });
    await writeConfig();
  });

  afterEach(async () => {
    await gateway?.close();
    gateway = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  async function writeConfig(options: Record<string, unknown> = {}) {
    await writeFile(configPath, JSON.stringify({ port: 0, tokenFile: "token", ...options }), { mode: 0o600 });
  }

  async function start(signal?: AbortSignal) {
    gateway = await startMcpHttp({ serverOptions, configPath, signal });
    return gateway.address.url;
  }

  function authHeaders(extra: Record<string, string> = {}) {
    return { Authorization: `Bearer ${token}`, ...extra };
  }

  function post(url: string, message: unknown, extra: Record<string, string> = {}) {
    return fetch(url, {
      method: "POST",
      headers: authHeaders({ Accept: jsonAccept, "Content-Type": "application/json", ...extra }),
      body: JSON.stringify(message),
    });
  }

  function initialize(url: string, extra: Record<string, string> = {}, version = protocolVersion) {
    return post(url, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "test", version: "1" } },
    }, extra);
  }

  async function openSession(url: string, extra: Record<string, string> = {}, version = protocolVersion) {
    const response = await initialize(url, extra, version);
    expect(response.status).toBe(200);
    const sessionId = response.headers.get("mcp-session-id");
    expect(sessionId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await response.json()).toMatchObject({ result: { protocolVersion: version } });
    const headers = { "Mcp-Session-Id": sessionId!, "Mcp-Protocol-Version": version, ...extra };
    const initialized = await post(url, { jsonrpc: "2.0", method: "notifications/initialized" }, headers);
    expect(initialized.status).toBe(202);
    expect(await initialized.text()).toBe("");
    return headers;
  }

  function rawRequest(url: string, headers: Record<string, string | string[]>, chunks: Buffer[] = []) {
    return new Promise<number | undefined>((resolve, reject) => {
      const req = request(url, { method: "POST", headers }, (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      req.on("error", reject);
      for (const chunk of chunks) req.write(chunk);
      req.end();
    });
  }

  it("authenticates a negotiated session, dispatches bridge tools and closes the session", async () => {
    const url = await start();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const headers = await openSession(url, {}, "2025-06-18");
    const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
    const response = await post(url, list, headers);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toMatchObject({ id: 2, result: { tools: [{ name: "status" }] } });

    const call = await post(url, {
      jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "status" },
    }, headers);
    expect(await call.json()).toMatchObject({ id: 3, result: { structuredContent: { ready: true } } });
    expect((await fetch(url, { method: "DELETE", headers })).status).toBe(401);
    expect((await fetch(url, { method: "DELETE", headers: authHeaders(headers) })).status).toBe(204);
    expect((await post(url, list, headers)).status).toBe(404);
  });

  it("denies missing credentials, invalid hosts, unlisted origins and query strings", async () => {
    const url = await start();
    const noAuth = await fetch(url);
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("www-authenticate")).toBe("Bearer");
    expect((await fetch(url, { headers: { Authorization: `Bearer ${randomBytes(32).toString("base64url")}` } })).status).toBe(401);
    expect(await rawRequest(url, authHeaders({ Host: "other.example.test" }))).toBe(403);
    expect(await rawRequest(url, { ...authHeaders(), Origin: ["https://other.example.test", "null"] })).toBe(400);
    expect((await initialize(url, { Origin: "https://other.example.test" })).status).toBe(403);
    expect((await fetch(url + "?mode=other", { headers: authHeaders() })).status).toBe(404);
  });

  it("matches an exact configured origin without setting CORS headers", async () => {
    const origin = "https://client.example.test";
    await writeConfig({ allowedOrigins: [origin] });
    const url = await start();
    expect((await initialize(url, { Origin: origin + ".other.test" })).status).toBe(403);
    const allowed = await initialize(url, { Origin: origin });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.has("access-control-allow-origin")).toBe(false);
    const headers = {
      "Mcp-Session-Id": allowed.headers.get("mcp-session-id")!,
      "Mcp-Protocol-Version": protocolVersion,
    };
    expect((await fetch(url, { method: "DELETE", headers: authHeaders(headers) })).status).toBe(403);
    expect((await fetch(url, { method: "DELETE", headers: authHeaders({ ...headers, Origin: origin }) })).status).toBe(204);
  });

  it("rejects malformed bodies, missing headers and attempts to switch protocol versions", async () => {
    const url = await start();
    const headers = await openSession(url);
    const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
    expect((await post(url, list)).status).toBe(400);
    expect((await post(url, list, { "Mcp-Session-Id": headers["Mcp-Session-Id"] })).status).toBe(400);
    expect((await post(url, list, { ...headers, "Mcp-Protocol-Version": "2025-06-18" })).status).toBe(400);
    expect((await post(url, list, { ...headers, "Mcp-Protocol-Version": "2026-07-28" })).status).toBe(400);
    expect((await post(url, list, { ...headers, "Mcp-Session-Id": "invalid" })).status).toBe(400);
    expect((await post(url, list, { ...headers, "Mcp-Session-Id": randomBytes(32).toString("base64url") })).status).toBe(404);
    expect((await initialize(url, headers)).status).toBe(400);
    expect((await post(url, {
      ...list,
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
    }, headers)).status).toBe(400);
    expect((await post(url, { ...list, method: "server/discover" }, headers)).status).toBe(400);
    expect((await post(url, [list], headers)).status).toBe(400);
    expect((await post(url, list, { ...headers, Accept: "application/json" })).status).toBe(406);
    expect((await post(url, list, { ...headers, "Content-Type": "text/plain" })).status).toBe(415);
    const invalid = await fetch(url, {
      method: "POST",
      headers: authHeaders({ ...headers, Accept: jsonAccept, "Content-Type": "application/json" }),
      body: "{",
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: -32700 } });
  });

  it("streams resource notifications over authenticated GET and disconnects at shutdown", async () => {
    const abort = new AbortController();
    const url = await start(abort.signal);
    const headers = await openSession(url);
    const subscribe = await post(url, {
      jsonrpc: "2.0", id: 2, method: "resources/subscribe", params: { uri: eventUri },
    }, headers);
    expect(await subscribe.json()).toMatchObject({ result: {} });
    expect(gateway!.notify(eventUri)).toBe(false);
    const sseHeaders = { ...headers, Accept: "text/event-stream" };
    expect((await fetch(url, { headers: sseHeaders })).status).toBe(401);
    const stream = await fetch(url, { headers: authHeaders(sseHeaders), signal: AbortSignal.timeout(3_000) });
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    expect(stream.headers.get("cache-control")).toBe("no-store");
    expect((await fetch(url, { headers: authHeaders(sseHeaders) })).status).toBe(409);

    const reader = stream.body!.getReader();
    expect(gateway!.notify(eventUri)).toBe(true);
    const decoder = new TextDecoder();
    let output = "";
    while (!output.includes("notifications/resources/updated")) {
      const part = await reader.read();
      expect(part.done).toBe(false);
      output += decoder.decode(part.value, { stream: true });
    }
    expect(output).toContain(`"uri":"${eventUri}"`);
    abort.abort();
    await gateway!.close();
    expect(await reader.read().then((part) => part.done, () => true)).toBe(true);
    expect(gateway!.notify(eventUri)).toBe(false);
    await expect(fetch(url)).rejects.toThrow();
  });

  it("covers declared waits without extending unrelated or malformed tool calls", () => {
    const deadline = (name:string, wait_seconds:number) => requestDeadlineMs({
      method:"tools/call", params:{name,arguments:{wait_seconds}},
    });
    for (const name of ["send_message","reply","wait_for_reply","pending_requests","wait_for_task"]) {
      expect(deadline(name, 0)).toBe(40_000);
      expect(deadline(name, 45)).toBe(65_000);
      expect(deadline(name, 120)).toBe(140_000);
      expect(deadline(name, 121)).toBe(40_000);
    }
    expect(deadline("connect", 120)).toBe(40_000);
  });

  it("releases a disconnected tool wait without closing the HTTP session", async () => {
    let started = false, cancelled = false;
    gateway = await startMcpHttp({ configPath, signal:undefined, serverOptions:{
      ...serverOptions,
      call: async (_name:string, _args:unknown, {signal}:{signal:AbortSignal}) => {
        started=true;
        await new Promise<void>(resolve=>signal.addEventListener("abort",()=>{cancelled=true;resolve();},{once:true}));
        return {ready:false};
      },
    }});
    const url = gateway.address.url;
    const headers = await openSession(url);
    const controller = new AbortController();
    const waiting = fetch(url, {
      method:"POST", signal:controller.signal,
      headers:authHeaders({Accept:jsonAccept,"Content-Type":"application/json",...headers}),
      body:JSON.stringify({jsonrpc:"2.0",id:2,method:"tools/call",params:{name:"status",arguments:{}}}),
    }).catch(error=>error.name);
    await expect.poll(()=>started).toBe(true);
    controller.abort();
    expect(await waiting).toBe("AbortError");
    await expect.poll(()=>cancelled).toBe(true);
    const ping = await post(url, {jsonrpc:"2.0",id:3,method:"ping"}, headers);
    expect(await ping.json()).toEqual({jsonrpc:"2.0",id:3,result:{}});
  });

  it("limits session creation, declared and chunked bodies, and HTTP request rate", async () => {
    const url = await start();
    const chunkHeaders = authHeaders({ Accept: jsonAccept, "Content-Type": "application/json" });
    expect((await fetch(url, {
      method: "POST", headers: chunkHeaders, body: " ".repeat(256 * 1024 + 1),
    })).status).toBe(413);
    expect(await rawRequest(url, chunkHeaders, [Buffer.alloc(256 * 1024), Buffer.from("x")])).toBe(413);

    for (let index = 0; index < 8; index++) {
      const response = await initialize(url);
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    }
    expect((await initialize(url)).status).toBe(503);

    const responses = await Promise.all(Array.from({ length: 8 }, async () => {
      const statuses: number[] = [];
      for (let index = 0; index < 8; index++) {
        const response = await fetch(url, { method: "OPTIONS", headers: authHeaders() });
        statuses.push(response.status);
        await response.arrayBuffer();
      }
      return statuses;
    }));
    expect(responses.flat()).toContain(429);
  });

  it("refuses readable tokens, symlinked configs and non-loopback cleartext", async () => {
    await chmod(join(directory, "token"), 0o644);
    await expect(start()).rejects.toThrow("owner-only regular file");
    await chmod(join(directory, "token"), 0o600);
    const alias = join(directory, "alias.json");
    await symlink(configPath, alias);
    await expect(startMcpHttp({ serverOptions, configPath: alias, signal: undefined })).rejects.toThrow("owner-only regular file");
    await writeConfig({ host: "192.0.2.1" });
    await expect(start()).rejects.toThrow("requires TLS");
    await writeConfig({ host: "0.0.0.0", tls: { certFile: "cert", keyFile: "key" } });
    await expect(start()).rejects.toThrow("specific bind address");
  });
});
