// Copyright (c) 2026 Mun Boon
// SPDX-License-Identifier: Apache-2.0
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { parseMcpArgs } from "../scripts/bridge-mcp.mjs";
import { runCentralStdio } from "../scripts/central-mcp.mjs";

const metaKey = "io.modelcontextprotocol/protocolVersion";
const modernVersion = "2026-07-28";
const jsonrpc = "2.0";
const rpc = (id: number, method: string, params = {}) => ({ jsonrpc, id, method, params });
const notice = (method: string, params = {}) => ({ jsonrpc, method, params });
const result = (id: number, value = {}) => ({ jsonrpc, id, result: value });

function start(fetch: (path: string, init: RequestInit) => Promise<Response>) {
  const input = new PassThrough();
  const output = new PassThrough();
  const frames: unknown[] = [];
  let remainder = "";
  output.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (remainder + chunk).split("\n");
    remainder = lines.pop() ?? "";
    for (const line of lines) frames.push(JSON.parse(line));
  });
  const done = runCentralStdio({ input, output, fetch });
  return {
    frames,
    send: (...messages: unknown[]) => input.write(messages.map(message => JSON.stringify(message) + "\n").join("")),
    async close() {
      input.end();
      await done;
    },
  };
}

function eventStream(signal: AbortSignal | null | undefined) {
  let stream: ReadableStreamDefaultController<Uint8Array>;
  let finish!: () => void;
  const cancelled = new Promise<void>(resolve => { finish = resolve; });
  const events = new ReadableStream<Uint8Array>({
    start(controller) { stream = controller; },
    cancel() { finish(); },
  });
  signal?.addEventListener("abort", () => { finish(); stream.error(Error("cancelled")); }, { once: true });
  return {
    response: new Response(events, { headers: { "Content-Type": "text/event-stream" } }),
    enqueue: (text: string) => stream.enqueue(new TextEncoder().encode(text)),
    cancelled,
  };
}

describe("central MCP stdio relay", () => {
  it("accepts the central endpoint command and rejects options specific to a local server", () => {
    expect(parseMcpArgs(["central", "agent.json", "--enrollment-file", "once.json"])).toMatchObject({
      transport: "central", enrollment: "once.json",
    });
    expect(() => parseMcpArgs(["central", "agent.json", "--manual"])).toThrow();
  });

  it.each(["2025-11-25", "2025-06-18"])("pins negotiated %s, opens an announcement stream and deletes the session", async version => {
    const announcement = notice("notifications/resources/updated", { uri: "bridge://inbox" });
    const posts: string[] = [];
    const fetch = vi.fn(async (path: string, init: RequestInit) => {
      expect(path).toBe("/mcp");
      const headers = new Headers(init.headers);
      expect(headers.get("mcp-protocol-version")).toBe(version);
      if (init.method === "POST") {
        const message = JSON.parse(String(init.body));
        posts.push(message.method);
        if (message.method === "initialize") {
          expect(headers.has("mcp-session-id")).toBe(false);
          return Response.json(result(message.id, { protocolVersion: version }), { headers: { "Mcp-Session-Id": "session" } });
        }
        expect(headers.get("mcp-session-id")).toBe("session");
        if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
        return Response.json(result(message.id));
      }
      expect(headers.get("mcp-session-id")).toBe("session");
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      const stream = eventStream(init.signal);
      stream.enqueue("event: message\r\ndata: " + JSON.stringify(announcement).slice(0, 10));
      stream.enqueue(JSON.stringify(announcement).slice(10) + "\r\n\r\n");
      return stream.response;
    });
    const relay = start(fetch);
    try {
      relay.send(rpc(1, "initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "test", version: "1" } }));
      await vi.waitFor(() => expect(relay.frames).toEqual([result(1, { protocolVersion: version })]));
      relay.send(notice("notifications/initialized"), rpc(2, "resources/subscribe", { uri: "bridge://inbox" }));
      await vi.waitFor(() => expect(relay.frames).toEqual(expect.arrayContaining([announcement, result(2)])));
      expect(posts).toEqual(["initialize", "notifications/initialized", "resources/subscribe"]);
    } finally {
      await relay.close();
    }
    expect(fetch.mock.calls.at(-1)?.[1].method).toBe("DELETE");
  });

  it("resumes only the legacy GET after a dropped announcement stream", async () => {
    let requests = 0;
    const fetch = vi.fn(async (_path: string, init: RequestInit) => {
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      if (init.method === "POST") {
        const message = JSON.parse(String(init.body));
        if (message.method === "initialize") {
          return Response.json(result(message.id, { protocolVersion: "2025-11-25" }), {
            headers: { "Mcp-Session-Id": "session" },
          });
        }
        if (message.method === "resources/subscribe") return Response.json(result(message.id));
        return new Response(null, { status: 202 });
      }
      requests++;
      if (requests === 1) {
        return new Response("retry: 1000\nid: announcement-1\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      expect(new Headers(init.headers).get("last-event-id")).toBe("announcement-1");
      return eventStream(init.signal).response;
    });
    const relay = start(fetch);
    try {
      relay.send(rpc(1, "initialize", { protocolVersion: "2025-11-25" }), notice("notifications/initialized"));
      await vi.waitFor(() => expect(fetch.mock.calls).toHaveLength(2));
      expect(requests).toBe(0);
      relay.send(rpc(2, "resources/subscribe", { uri: "bridge://agent/inbox" }));
      await vi.waitFor(() => expect(requests).toBe(2), { timeout: 2500 });
      expect(fetch.mock.calls.filter(call => call[1].method === "POST")).toHaveLength(3);
    } finally {
      await relay.close();
    }
  });

  it("forwards modern subscription announcements and aborts the exact POST, while tool calls run concurrently", async () => {
    const announcement = notice("notifications/subscriptions/acknowledged");
    const methods: string[] = [];
    let cancelled: Promise<void> | undefined;
    const fetch = vi.fn(async (_path: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      const message = JSON.parse(String(init.body));
      expect(init.method).toBe("POST");
      expect(headers.get("mcp-protocol-version")).toBe(modernVersion);
      expect(headers.get("mcp-method")).toBe(message.method);
      expect(headers.has("mcp-session-id")).toBe(false);
      expect(message.params._meta[metaKey]).toBe(modernVersion);
      methods.push(message.method);
      if (message.method === "subscriptions/listen") {
        const stream = eventStream(init.signal);
        cancelled = stream.cancelled;
        stream.enqueue("data: " + JSON.stringify(announcement) + "\n\n");
        return stream.response;
      }
      expect(headers.get("mcp-name")).toBe("bridge://inbox");
      return Response.json(result(message.id, { contents: [] }));
    });
    const relay = start(fetch);
    try {
      relay.send(rpc(1, "subscriptions/listen", { notifications: { resourceSubscriptions: ["bridge://inbox"] } }));
      await vi.waitFor(() => expect(relay.frames).toEqual([announcement]));
      relay.send(rpc(2, "resources/read", { uri: "bridge://inbox", _meta: { [metaKey]: modernVersion } }));
      await vi.waitFor(() => expect(relay.frames).toContainEqual(result(2, { contents: [] })));
      relay.send(notice("notifications/cancelled", { requestId: 1 }));
      await cancelled;
      expect(methods).toEqual(["subscriptions/listen", "resources/read"]);
      expect(relay.frames).toEqual([announcement, result(2, { contents: [] })]);
    } finally {
      await relay.close();
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not replay a failed mutating request or expose transport details", async () => {
    const fetch = vi.fn(async (_path: string, _init: RequestInit) => {
      throw Error("transport debug string");
    });
    const relay = start(fetch);
    try {
      relay.send(rpc(1, "tools/call", { name: "send_message", _meta: { [metaKey]: modernVersion } }));
      await vi.waitFor(() => expect(relay.frames).toEqual([{
        jsonrpc, id: 1, error: { code: -32603, message: "Central MCP request failed. Check the operation before retrying." },
      }]));
    } finally {
      await relay.close();
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
