import { PassThrough, Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createMcpSession, runStdio, validateToolArguments } from "../scripts/mcp-protocol.mjs";

const resource = { uri: "bridge://inbox", name: "inbox", mimeType: "application/json" };
const tool = {
  name: "bridge_lookup",
  description: "Read an example item.",
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: { name: { type: "string", minLength: 1, maxLength: 40 } },
  },
};
const clientInfo = { name: "unit-test", version: "1.0.0" };
const versionKey = "io.modelcontextprotocol/protocolVersion";
const subscriptionKey = "io.modelcontextprotocol/subscriptionId";
const modernMeta = {
  [versionKey]: "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

function request(id: string | number, method: string, params?: Record<string, unknown>) {
  return { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
}

function modernRequest(id: string | number, method: string, params: Record<string, unknown> = {}) {
  return request(id, method, { ...params, _meta: modernMeta });
}

function notification(method: string, params?: Record<string, unknown>) {
  return { jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) };
}

function initialize(protocolVersion = "2025-11-25") {
  return request(1, "initialize", { protocolVersion, clientInfo, capabilities: {} });
}

function setup(call = vi.fn().mockResolvedValue({ ok: true })) {
  const send = vi.fn();
  const readResource = vi.fn().mockResolvedValue({ unread: 2 });
  const session = createMcpSession({
    tools: [tool], resources: [resource], call, readResource, send, instructions: "Use the example tool.",
  });
  return { session, call, send, readResource };
}

async function open(session: ReturnType<typeof createMcpSession>) {
  await session.handle(initialize());
  await session.handle(notification("notifications/initialized"));
}

function stdioOutput() {
  const output = new PassThrough();
  const frames: unknown[] = [];
  let partial = "";
  output.setEncoding("utf8").on("data", (chunk: string) => {
    partial += chunk;
    let newline: number;
    while ((newline = partial.indexOf("\n")) !== -1) {
      frames.push(JSON.parse(partial.slice(0, newline)));
      partial = partial.slice(newline + 1);
    }
  });
  return { output, frames };
}

function line(message: unknown) {
  return JSON.stringify(message) + "\n";
}

describe("MCP session", () => {
  it.each(["2025-11-25", "2025-06-18"])("negotiates %s and serves static capabilities", async (version) => {
    const { session, call } = setup();
    expect(await session.handle(request(2, "ping"))).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
    expect(await session.handle(request(3, "tools/list"))).toMatchObject({ error: { code: -32000 } });
    expect(await session.handle(initialize(version))).toEqual({
      jsonrpc: "2.0", id: 1, result: {
        protocolVersion: version,
        serverInfo: { name: "open-agent-bridge", version: "0.1.0" },
        capabilities: { tools: {}, resources: { subscribe: true } },
        instructions: "Use the example tool.",
      },
    });
    expect(await session.handle(notification("notifications/initialized"))).toBeNull();
    expect(await session.handle(request(4, "tools/list"))).toMatchObject({ result: { tools: [tool] } });
    expect(await session.handle(request(5, "tools/call", { name: tool.name, arguments: { name: "a" } }))).toMatchObject({
      result: { structuredContent: { ok: true }, content: [{ type: "text", text: '{"ok":true}' }] },
    });
    expect(call).toHaveBeenCalledWith(tool.name, { name: "a" }, { signal: expect.any(AbortSignal), requestId: 5 });
  });

  it("offers a compatible legacy version and rejects malformed requests without repeating client values", async () => {
    const { session, call } = setup();
    expect(await session.handle(initialize("2026-07-28"))).toMatchObject({ result: { protocolVersion: "2025-11-25" } });
    await session.handle(notification("notifications/initialized"));
    for (const message of [
      [{ jsonrpc: "2.0", method: "ping", id: 1 }],
      { jsonrpc: "1.0", method: "ping", id: 1 },
      { jsonrpc: "2.0", method: "ping", id: null },
      { jsonrpc: "2.0", method: "ping", id: 0.5 },
    ]) {
      expect(await session.handle(message)).toMatchObject({ error: { code: -32600 } });
    }
    expect(await session.handle(request(2, "tools/call", { name: tool.name, arguments: ["example"] }))).toMatchObject({
      error: { code: -32602 },
    });
    expect(await session.handle(request(2, "tools/call", { name: "internal-sentinel" }))).toMatchObject({
      error: { code: -32602, message: "Unknown tool." },
    });
    expect(await session.handle(request(2, "internal-sentinel"))).toMatchObject({
      error: { code: -32601, message: "Method not found." },
    });
    expect(await session.handle(notification("tools/call", { name: tool.name, arguments: { name: "x" } }))).toBeNull();
    expect(await session.handle(request(2, "tools/list", { cursor: "invalid" }))).toMatchObject({ error: { code: -32602 } });
    expect(call).not.toHaveBeenCalled();
  });

  it("validates arguments and surfaces only explicit public handler errors", async () => {
    const call = vi.fn()
      .mockRejectedValueOnce(new Error("internal-sentinel"))
      .mockRejectedValueOnce(Object.assign(new Error("internal-sentinel"), {
        code: "BRIDGE_UNAVAILABLE", publicMessage: "Bridge is unavailable.", data: { detail: "internal-sentinel" },
      }));
    const { session } = setup(call);
    await open(session);
    const run = (args: Record<string, unknown>) => session.handle(request(2, "tools/call", { name: tool.name, arguments: args }));
    const invalid = await run({ name: "", extra: "internal-sentinel" });
    expect(invalid).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(invalid)).not.toContain("internal-sentinel");
    expect(call).not.toHaveBeenCalled();
    const unknownError = await run({ name: "example" });
    expect(unknownError).toMatchObject({
      result: { isError: true, content: [{ type: "text", text: "Tool call failed." }] },
    });
    const safeError = await run({ name: "example" });
    expect(safeError).toMatchObject({
      result: { isError: true, structuredContent: { error: { code: "BRIDGE_UNAVAILABLE", message: "Bridge is unavailable." } } },
    });
    expect(JSON.stringify([unknownError, safeError])).not.toContain("internal-sentinel");
  });

  it("reads known resources and sends updates only while subscribed", async () => {
    const { session, send, readResource } = setup();
    await open(session);
    expect(await session.handle(request(2, "resources/list"))).toMatchObject({ result: { resources: [resource] } });
    expect(await session.handle(request(3, "resources/templates/list"))).toMatchObject({ result: { resourceTemplates: [] } });
    expect(await session.handle(request(4, "resources/read", { uri: resource.uri }))).toMatchObject({
      result: { contents: [{ uri: resource.uri, mimeType: resource.mimeType, text: '{"unread":2}' }] },
    });
    expect(readResource).toHaveBeenCalledWith(resource.uri, { signal: expect.any(AbortSignal) });
    expect(await session.handle(request(5, "resources/read", { uri: "bridge://other" }))).toMatchObject({
      error: { code: -32002, message: "Resource not found." },
    });
    expect(session.notify(resource.uri)).toBe(false);
    expect(await session.handle(request(6, "resources/subscribe", { uri: resource.uri }))).toMatchObject({ result: {} });
    expect(session.notify(resource.uri)).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith(notification("notifications/resources/updated", { uri: resource.uri }));
    expect(await session.handle(request(7, "resources/unsubscribe", { uri: resource.uri }))).toMatchObject({ result: {} });
    expect(session.notify(resource.uri)).toBe(false);
  });

  it("supports stateless discovery and calls without a handshake", async () => {
    const { session } = setup();
    expect(await session.handle(modernRequest("discover", "server/discover"))).toMatchObject({
      result: {
        supportedVersions: ["2026-07-28"], resultType: "complete",
        capabilities: { tools: {}, resources: { subscribe: true } }, ttlMs: 0, cacheScope: "private",
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "open-agent-bridge" } },
      },
    });
    expect(await session.handle(modernRequest("list", "tools/list"))).toMatchObject({
      result: { tools: [tool], resultType: "complete", ttlMs: 0, cacheScope: "private" },
    });
    expect(await session.handle(request(2, "ping", { _meta: { ...modernMeta, [versionKey]: "2090-01-01" } })))
      .toMatchObject({ error: { code: -32022, data: { requested: "2090-01-01", supported: expect.arrayContaining(["2026-07-28"]) } } });
    expect(await session.handle(request(2, "server/discover", { _meta: { [versionKey]: "2026-07-28" } })))
      .toMatchObject({ error: { code: -32602 } });
    expect(await session.handle(modernRequest("call", "tools/call", { name: tool.name, arguments: { name: "a" } })))
      .toMatchObject({ result: { resultType: "complete", structuredContent: { ok: true } } });
  });

  it("acknowledges only supported subscription filters and correlates updates", async () => {
    const { session, send } = setup();
    const listen = (id: string) => session.handle(modernRequest(id, "subscriptions/listen", {
      notifications: { toolsListChanged: true, resourceSubscriptions: [resource.uri, "bridge://other"] },
    }));
    const first = listen("first");
    const second = listen("second");
    expect(send).toHaveBeenNthCalledWith(1, notification("notifications/subscriptions/acknowledged", {
      _meta: { [subscriptionKey]: "first" }, notifications: { resourceSubscriptions: [resource.uri] },
    }));
    expect(send).toHaveBeenNthCalledWith(2, notification("notifications/subscriptions/acknowledged", {
      _meta: { [subscriptionKey]: "second" }, notifications: { resourceSubscriptions: [resource.uri] },
    }));
    expect(session.notify(resource.uri)).toBe(true);
    expect(send).toHaveBeenNthCalledWith(3, notification("notifications/resources/updated", {
      uri: resource.uri, _meta: { [subscriptionKey]: "first" },
    }));
    await session.handle(notification("notifications/cancelled", { requestId: "first", reason: "example reason" }));
    expect(await first).toBeNull();
    session.close();
    expect(await second).toMatchObject({ result: { resultType: "complete", _meta: { [subscriptionKey]: "second" } } });
    expect(session.notify(resource.uri)).toBe(false);
  });

  it("cancels active work, rejects duplicate IDs, and returns promptly from close", async () => {
    const call = vi.fn<(name: string, args: Record<string, unknown>, context: { signal: AbortSignal }) => Promise<never>>()
      .mockImplementation(() => new Promise(() => {}));
    const { session } = setup(call);
    await open(session);
    const run = (id: string) => session.handle(request(id, "tools/call", { name: tool.name, arguments: { name: "a" } }));
    const first = run("first");
    const second = run("second");
    expect(await run("first")).toMatchObject({ error: { code: -32600, message: "Duplicate request ID." } });
    expect(await session.handle(request("ping", "ping"))).toMatchObject({ result: {} });
    await session.handle(notification("notifications/cancelled", { requestId: "first" }));
    expect(await first).toBeNull();
    expect(call.mock.calls[0][2].signal.aborted).toBe(true);
    expect(call.mock.calls[1][2].signal.aborted).toBe(false);
    session.close();
    expect(await second).toBeNull();
    expect(call.mock.calls[1][2].signal.aborted).toBe(true);
  });

  it("bounds concurrent callbacks even when cancelled work ignores its signal", async () => {
    const call = vi.fn().mockImplementation(() => new Promise(() => {}));
    const { session } = setup(call);
    await open(session);
    const run = (id: number) => session.handle(request(id, "tools/call", { name: tool.name, arguments: { name: "a" } }));
    const pending = Array.from({ length: 16 }, (_, index) => run(index + 10));
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(16));
    await session.handle(notification("notifications/cancelled", { requestId: 10 }));
    expect(await pending[0]).toBeNull();
    expect(await run(100)).toMatchObject({ error: { code: -32603, message: "Too many active requests." } });
    session.close();
    expect(await Promise.all(pending)).toEqual(Array(16).fill(null));
  });
});

describe("MCP tool schemas", () => {
  it("checks nested bounds, enums, UUIDs, patterns, unions, and object keys", () => {
    const schema = {
      type: "object", additionalProperties: false, required: ["id", "labels", "meta"],
      properties: {
        id: { type: "string", format: "uuid" },
        labels: { type: "array", minItems: 1, maxItems: 3, uniqueItems: true, items: {
          type: "string", minLength: 2, maxLength: 4, pattern: "^[A-Za-z]+$", enum: ["blue", "red"],
        } },
        meta: {
          type: "object", minProperties: 1, maxProperties: 2,
          additionalProperties: { type: ["string", "boolean", "number"], maxLength: 4, minimum: -2.2, maximum: 0 },
        },
      },
    };
    const valid = { id: "00000000-0000-4000-8000-000000000000", labels: ["blue", "red"], meta: { a: -0.5, b: false } };
    expect(validateToolArguments(schema, valid)).toBe(true);
    for (const wrong of [
      { id: "not-a-uuid" }, { labels: [] }, { labels: ["blue", "blue"] }, { labels: ["A"] },
      { labels: ["red;"] }, { labels: ["green"] }, { meta: { a: 0.5 } }, { meta: {} },
      { meta: { a: "length" } }, { meta: { a: [], b: false } }, { meta: { a: true, b: 0, c: "ok" } },
      JSON.parse('{"meta":{"__proto__":"bad"}}'), { unknown: true },
    ]) expect(validateToolArguments(schema, { ...valid, ...wrong })).toBe(false);
    expect(validateToolArguments({ type: "object", properties: { count: { type: "integer", minimum: 0 } } }, { count: 0.5 }))
      .toBe(false);
  });

  it("takes a defensive descriptor snapshot and rejects unknown schema keywords and duplicates", async () => {
    const descriptor = structuredClone(tool);
    const session = createMcpSession({ tools: [descriptor], call: () => ({ ok: true }) });
    descriptor.inputSchema.additionalProperties = true;
    await open(session);
    expect(await session.handle(request(2, "tools/list"))).toMatchObject({ result: { tools: [tool] } });
    expect(() => createMcpSession({ tools: [tool, tool], call: () => ({}) })).toThrow("Duplicate MCP descriptor.");
    expect(() => createMcpSession({
      tools: [{ ...tool, inputSchema: { type: "object", $ref: "https://example.invalid/schema" } }],
      call: () => ({}),
    })).toThrow("Unsupported tool schema.");
  });
});

describe("MCP stdio", () => {
  it("reassembles split UTF-8 frames, rejects oversized or malformed input, and keeps stdout valid", async () => {
    const { output, frames } = stdioOutput();
    const first = Buffer.from(line(initialize()));
    const callFrame = Buffer.from(line(request(4, "tools/call", { name: tool.name, arguments: { name: "café" } })));
    const split = callFrame.indexOf(0xc3) + 1;
    const chunks = [
      first.subarray(0, 5), first.subarray(5), line(notification("notifications/initialized")), "bad json\n",
      Buffer.alloc(1024 * 1024, 0x61), Buffer.from("a\n"), Buffer.from([0xff, 0x0a]),
      callFrame.subarray(0, split), callFrame.subarray(split), line(request(5, "ping")),
    ];
    const call = vi.fn((_name, args) => ({ value: args.name }));
    await runStdio({ input: Readable.from(chunks), output, tools: [tool], call });
    expect(frames).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 1, result: expect.objectContaining({ protocolVersion: "2025-11-25" }) }),
      expect.objectContaining({ id: null, error: { code: -32700, message: "MCP message is too large." } }),
      expect.objectContaining({ id: 4, result: expect.objectContaining({ structuredContent: { value: "café" } }) }),
      { jsonrpc: "2.0", id: 5, result: {} },
    ]));
    expect(frames.filter((frame) => JSON.stringify(frame).includes("Parse error."))).toHaveLength(2);
    expect(frames).toHaveLength(6);
  });

  it("processes cancellation and ping while a tool runs and aborts active work on EOF", async () => {
    const { output, frames } = stdioOutput();
    const input = new PassThrough();
    const call = vi.fn<(name: string, args: Record<string, unknown>, context: { signal: AbortSignal }) => Promise<never>>()
      .mockImplementation(() => new Promise(() => {}));
    const onSession = vi.fn();
    const running = runStdio({ input, output, tools: [tool], call, onSession });
    input.write(line(initialize()) + line(notification("notifications/initialized"))
      + line(request(2, "tools/call", { name: tool.name, arguments: { name: "a" } }))
      + line(request(3, "tools/call", { name: tool.name, arguments: { name: "b" } }))
      + line(notification("notifications/cancelled", { requestId: 2 }))
      + line(request(4, "ping")));
    await vi.waitFor(() => {
      expect(onSession).toHaveBeenCalledOnce();
      expect(call).toHaveBeenCalledTimes(2);
      expect(call.mock.calls[0][2].signal.aborted).toBe(true);
      expect(frames).toContainEqual({ jsonrpc: "2.0", id: 4, result: {} });
    });
    input.end();
    await running;
    expect(call.mock.calls[1][2].signal.aborted).toBe(true);
    expect(frames).toHaveLength(2);
  });

  it("exposes resource notifications through onSession and can stop on an external signal", async () => {
    const { output, frames } = stdioOutput();
    const input = new PassThrough();
    const controller = new AbortController();
    let session: ReturnType<typeof createMcpSession> | undefined;
    const running = runStdio({
      input, output, resources: [resource], readResource: () => ({}), signal: controller.signal,
      onSession: (activeSession) => { session = activeSession; },
    });
    input.write(line(initialize()) + line(notification("notifications/initialized"))
      + line(request(2, "resources/subscribe", { uri: resource.uri })));
    await vi.waitFor(() => expect(frames).toContainEqual({ jsonrpc: "2.0", id: 2, result: {} }));
    expect(session?.notify(resource.uri)).toBe(true);
    expect(frames).toContainEqual(notification("notifications/resources/updated", { uri: resource.uri }));
    controller.abort();
    await running;
    expect(session?.notify(resource.uri)).toBe(false);
  });

  it("discards an unterminated frame on EOF", async () => {
    const { output, frames } = stdioOutput();
    const input = Readable.from([line(request(1, "ping")), JSON.stringify(request(2, "ping"))]);
    await runStdio({ input, output });
    expect(frames).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
  });
});
