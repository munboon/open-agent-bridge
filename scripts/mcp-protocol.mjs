// Copyright (c) 2026 Mun Boon
// SPDX-License-Identifier: Apache-2.0
// MCP over stdio. This module has no bridge, host, or filesystem dependencies.
const MODERN_VERSION = "2026-07-28";
const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18"];
const PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
const SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId";
const SERVER = Object.freeze({ name: "open-agent-bridge", version: "0.1.0" });
const NO_CACHE = Object.freeze({ ttlMs: 0, cacheScope: "private" });

const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 4 * MAX_FRAME_BYTES;
const MAX_CONCURRENT_CALLS = 16;
const MAX_SUBSCRIPTIONS = 16;
const MAX_DEPTH = 32;
const MAX_JSON_NODES = 100_000;
const SCHEMA_TYPES = new Set(["object", "array", "string", "integer", "number", "boolean", "null"]);
const SCHEMA_KEYWORDS = new Set([
  "$schema", "type", "properties", "required", "additionalProperties", "items", "minItems",
  "maxItems", "minLength", "maxLength", "pattern", "format", "minimum", "maximum",
  "exclusiveMinimum", "exclusiveMaximum", "enum", "const", "title", "description",
  "default", "examples", "readOnly", "writeOnly", "deprecated", "minProperties", "maxProperties",
  "uniqueItems",
]);
const NUMBER_BOUNDS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"];
const SIZE_BOUNDS = ["minItems", "maxItems", "minLength", "maxLength", "minProperties", "maxProperties"];
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const JSON_SCHEMA_URLS = new Set([
  "https://json-schema.org/draft/2020-12/schema",
  "https://json-schema.org/draft/2020-12/schema#",
]);
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;

function isObject(value) {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isJson(value, depth = 0, budget = { remaining: MAX_JSON_NODES, text: MAX_OUTPUT_BYTES }) {
  if (depth > MAX_DEPTH || --budget.remaining < 0) return false;
  if (typeof value === "string") {
    budget.text -= value.length;
    return budget.text >= 0;
  }
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!isJson(item, depth + 1, budget)) return false;
    }
    return true;
  }
  return isObject(value) && Object.entries(value).every(([key, item]) => {
    budget.text -= key.length;
    return budget.text >= 0 && !UNSAFE_KEYS.has(key) && isJson(item, depth + 1, budget);
  });
}

function isId(value) {
  return Number.isSafeInteger(value) || (typeof value === "string" && value.length <= 256);
}

function isNonemptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function isImplementation(value) {
  return isObject(value) && isNonemptyString(value.name) && isNonemptyString(value.version);
}

function isResourceUri(value) {
  return typeof value === "string" && value.length <= 2048
    && /^[A-Za-z][A-Za-z0-9+.-]*:[^\s\x00-\x1f\x7f]+$/u.test(value)
    && URL.canParse(value);
}

function jsonRpcError(id, code, message, data) {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function checkSchema(schema) {
  if (typeof schema === "boolean") return;
  if (!isObject(schema) || Object.keys(schema).some((key) => !SCHEMA_KEYWORDS.has(key))) {
    throw new Error("Unsupported tool schema.");
  }
  if (schema.$schema !== undefined && !JSON_SCHEMA_URLS.has(schema.$schema)) {
    throw new Error("Unsupported tool schema dialect.");
  }
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (schema.type !== undefined && (types.length === 0 || types.some((type) => !SCHEMA_TYPES.has(type))
    || new Set(types).size !== types.length)) {
    throw new Error("Invalid tool schema type.");
  }
  if (NUMBER_BOUNDS.some((key) => schema[key] !== undefined && !Number.isFinite(schema[key]))
    || SIZE_BOUNDS.some((key) => schema[key] !== undefined && (!Number.isSafeInteger(schema[key]) || schema[key] < 0))
    || (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0))
    || (schema.required !== undefined && (!Array.isArray(schema.required)
      || schema.required.some((key) => typeof key !== "string")
      || new Set(schema.required).size !== schema.required.length))
    || (schema.uniqueItems !== undefined && typeof schema.uniqueItems !== "boolean")
    || (schema.examples !== undefined && !Array.isArray(schema.examples))
    || ["title", "description"].some((key) => schema[key] !== undefined && typeof schema[key] !== "string")
    || ["readOnly", "writeOnly", "deprecated"].some((key) => schema[key] !== undefined && typeof schema[key] !== "boolean")
    || (schema.format !== undefined && schema.format !== "uuid")
    || (schema.pattern !== undefined && (typeof schema.pattern !== "string" || schema.pattern.length > 256))) {
    throw new Error("Invalid tool schema constraints.");
  }
  if (schema.pattern !== undefined) {
    try {
      new RegExp(schema.pattern, "u");
    } catch {
      throw new Error("Invalid tool schema pattern.");
    }
  }
  if (schema.properties !== undefined) {
    if (!isObject(schema.properties)) throw new Error("Invalid tool schema properties.");
    Object.values(schema.properties).forEach(checkSchema);
  }
  if (schema.additionalProperties !== undefined) checkSchema(schema.additionalProperties);
  if (schema.items !== undefined) checkSchema(schema.items);
}

function matchesType(value, type) {
  switch (type) {
    case "null": return value === null;
    case "object": return isObject(value);
    case "array": return Array.isArray(value);
    case "integer": return Number.isSafeInteger(value);
    default: return typeof value === type;
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (!isObject(value)) return JSON.stringify(value);
  const sorted = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${sorted.join(",")}}`;
}

function matchesSchema(schema, value) {
  if (typeof schema === "boolean") return schema;
  if (schema.type !== undefined && ![schema.type].flat().some((type) => matchesType(value, type))) return false;
  if (schema.enum && !schema.enum.some((item) => canonicalJson(item) === canonicalJson(value))) return false;
  if (Object.hasOwn(schema, "const") && canonicalJson(schema.const) !== canonicalJson(value)) return false;
  if (isObject(value)) {
    if (schema.required?.some((key) => !Object.hasOwn(value, key))) return false;
    const properties = schema.properties ?? {};
    const entries = Object.entries(value);
    return entries.length >= (schema.minProperties ?? 0) && entries.length <= (schema.maxProperties ?? Infinity)
      && entries.every(([key, item]) => {
        const rule = Object.hasOwn(properties, key) ? properties[key] : (schema.additionalProperties ?? true);
        return matchesSchema(rule, item);
      });
  }
  if (Array.isArray(value)) {
    return value.length >= (schema.minItems ?? 0) && value.length <= (schema.maxItems ?? Infinity)
      && (schema.items === undefined || value.every((item) => matchesSchema(schema.items, item)))
      && (!schema.uniqueItems || new Set(value.map(canonicalJson)).size === value.length);
  }
  if (typeof value === "string") {
    if (schema.maxLength !== undefined && value.length > schema.maxLength * 2) return false;
    const length = schema.minLength !== undefined || schema.maxLength !== undefined ? [...value].length : 0;
    return length >= (schema.minLength ?? 0) && length <= (schema.maxLength ?? Infinity)
      && (schema.pattern === undefined || new RegExp(schema.pattern, "u").test(value))
      && (schema.format !== "uuid" || UUID.test(value));
  }
  if (typeof value === "number") {
    return value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity)
      && value > (schema.exclusiveMinimum ?? -Infinity) && value < (schema.exclusiveMaximum ?? Infinity);
  }
  return true;
}

export function validateToolArguments(inputSchema, args) {
  if (!isObject(inputSchema) || inputSchema.type !== "object" || !isJson(inputSchema)
    || !isObject(args) || !isJson(args)) return false;
  try {
    checkSchema(inputSchema);
    return matchesSchema(inputSchema, args);
  } catch {
    return false;
  }
}

function validAnnotations(kind, annotations) {
  if (annotations === undefined) return true;
  if (!isObject(annotations)) return false;
  if (kind === "tool") {
    return (annotations.title === undefined || typeof annotations.title === "string")
      && ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"].every(
        (key) => annotations[key] === undefined || typeof annotations[key] === "boolean",
      );
  }
  const { audience, priority, lastModified } = annotations;
  return (audience === undefined || (Array.isArray(audience) && audience.every((role) => role === "user" || role === "assistant")))
    && (priority === undefined || (typeof priority === "number" && priority >= 0 && priority <= 1))
    && (lastModified === undefined || (typeof lastModified === "string" && Number.isFinite(Date.parse(lastModified))));
}

function snapshotDescriptors(descriptors, kind) {
  if (!Array.isArray(descriptors) || !isJson(descriptors)) throw new Error("Invalid MCP descriptors.");
  const entries = new Map();
  for (const descriptor of JSON.parse(JSON.stringify(descriptors))) {
    if (!isObject(descriptor) || !isNonemptyString(descriptor.name)
      || (descriptor.description !== undefined && typeof descriptor.description !== "string")
      || (descriptor.title !== undefined && typeof descriptor.title !== "string")
      || !validAnnotations(kind, descriptor.annotations)
      || (descriptor._meta !== undefined && !isObject(descriptor._meta))) {
      throw new Error("Invalid MCP descriptor.");
    }
    let key;
    if (kind === "tool") {
      key = descriptor.name;
      if (!/^[A-Za-z0-9_.-]{1,128}$/u.test(key) || !isObject(descriptor.inputSchema)
        || descriptor.inputSchema.type !== "object") throw new Error("Invalid MCP tool descriptor.");
      checkSchema(descriptor.inputSchema);
      if (descriptor.outputSchema !== undefined) {
        if (!isObject(descriptor.outputSchema)) throw new Error("Invalid MCP tool output schema.");
        checkSchema(descriptor.outputSchema);
      }
    } else {
      key = descriptor.uri;
      if (!isResourceUri(key)
        || (descriptor.mimeType !== undefined && !isNonemptyString(descriptor.mimeType))
        || (descriptor.size !== undefined && (!Number.isSafeInteger(descriptor.size) || descriptor.size < 0))) {
        throw new Error("Invalid MCP resource descriptor.");
      }
    }
    if (entries.has(key)) throw new Error("Duplicate MCP descriptor.");
    entries.set(key, descriptor);
  }
  return entries;
}

function publicError(error, fallback) {
  if (error instanceof Error && typeof error.publicMessage === "string"
    && error.publicMessage.length > 0 && error.publicMessage.length <= 500
    && !/[\x00-\x1f\x7f]/u.test(error.publicMessage)) {
    const code = Number.isSafeInteger(error.code)
      || (typeof error.code === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(error.code))
      ? error.code : undefined;
    return { message: error.publicMessage, code };
  }
  return { message: fallback };
}

function toolError(message, code, outputSchema) {
  const error = { message, ...(code === undefined ? {} : { code }) };
  return {
    content: [{ type: "text", text: message }],
    ...(!outputSchema || matchesSchema(outputSchema, { error }) ? { structuredContent: { error } } : {}),
    isError: true,
  };
}

function paramsHaveOnly(params, allowed) {
  return Object.keys(params).every((key) => key === "_meta" || allowed.includes(key));
}

/**
 * @typedef {Object} SessionOptions
 * @property {ReadonlyArray<Record<string, unknown>>} [tools]
 * @property {ReadonlyArray<Record<string, unknown>>} [resources]
 * @property {(name: string, args: Record<string, unknown>, context: {signal: AbortSignal, requestId: string | number}) => unknown} [call]
 * @property {(uri: string, context: {signal: AbortSignal}) => unknown} [readResource]
 * @property {(message: Record<string, unknown>) => void} [send]
 * @property {(uri: string) => void} [onSubscribe]
 * @property {() => void} [onSubscriptionsChanged]
 * @property {string} [instructions]
 */

/** @param {SessionOptions} options */
export function createMcpSession({
  tools = [], resources = [], call, readResource, send = () => {}, instructions, onSubscribe, onSubscriptionsChanged,
} = {}) {
  const toolEntries = snapshotDescriptors(tools, "tool");
  const resourceEntries = snapshotDescriptors(resources, "resource");
  if ((toolEntries.size > 0 && typeof call !== "function")
    || (resourceEntries.size > 0 && typeof readResource !== "function")
    || typeof send !== "function" || (onSubscribe !== undefined && typeof onSubscribe !== "function") || (instructions !== undefined && typeof instructions !== "string")) {
    throw new Error("Invalid MCP session configuration.");
  }
  const capabilities = {
    ...(typeof call === "function" ? { tools: {} } : {}),
    ...(typeof readResource === "function" ? { resources: { subscribe: true } } : {}),
  };
  const legacySubscriptions = new Set();
  const subscriptionStreams = new Map();
  const inFlight = new Map();
  let legacyVersion;
  let initialized = false;
  let closed = false;
  let runningCalls = 0;

  function publish(method, params) {
    send({ jsonrpc: "2.0", method, params });
  }

  function isSubscribed(uri) {
    if (closed) return false;
    if (legacySubscriptions.has(uri)) return true;
    for (const entry of subscriptionStreams.values()) if (entry.uris.has(uri)) return true;
    return false;
  }

  function notify(uri) {
    if (closed || !resourceEntries.has(uri)) return false;
    let delivered = false;
    if (legacySubscriptions.has(uri)) {
      publish("notifications/resources/updated", { uri });
      delivered = true;
    }
    for (const [id, entry] of subscriptionStreams) {
      if (!entry.uris.has(uri)) continue;
      publish("notifications/resources/updated", { uri, _meta: { [SUBSCRIPTION_ID]: id } });
      delivered = true;
    }
    return delivered;
  }

  function close() {
    if (closed) return;
    closed = true;
    legacySubscriptions.clear();
    for (const controller of inFlight.values()) controller.abort();
    for (const entry of subscriptionStreams.values()) entry.finish(true);
  }

  function handleNotification(method, params) {
    if (method === "notifications/initialized" && legacyVersion && paramsHaveOnly(params, [])) {
      initialized = true;
    }
    if (method === "notifications/cancelled" && paramsHaveOnly(params, ["requestId", "reason"])
      && isId(params.requestId) && (params.reason === undefined || typeof params.reason === "string")) {
      inFlight.get(params.requestId)?.abort();
      subscriptionStreams.get(params.requestId)?.finish(false);
    }
    return null;
  }

  /** @param {unknown} message @param {AbortSignal} [transportSignal] */
  async function handle(message, transportSignal = undefined) {
    if (closed) return null;
    const id = isObject(message) && Object.hasOwn(message, "id") && isId(message.id) ? message.id : null;
    if (!isObject(message) || message.jsonrpc !== "2.0" || !isNonemptyString(message.method)
      || Object.hasOwn(message, "result") || Object.hasOwn(message, "error")) {
      return jsonRpcError(id, -32600, "Invalid request.");
    }
    const notification = !Object.hasOwn(message, "id");
    if (!notification && id === null) return jsonRpcError(null, -32600, "Invalid request ID.");
    const params = message.params === undefined ? {} : message.params;
    const invalidParams = (reason = "Invalid parameters.") => jsonRpcError(id, -32602, reason);
    if (!isObject(params) || !isJson(params) || (params._meta !== undefined && !isObject(params._meta))) {
      return notification ? null : invalidParams();
    }
    const { method } = message;
    if (notification) return handleNotification(method, params);
    if (inFlight.has(id) || subscriptionStreams.has(id)) return jsonRpcError(id, -32600, "Duplicate request ID.");

    const meta = params._meta ?? {};
    const modern = method === "server/discover" || (method === "subscriptions/listen" && !legacyVersion)
      || [PROTOCOL_VERSION, CLIENT_CAPABILITIES, CLIENT_INFO].some((key) => Object.hasOwn(meta, key));
    const respond = (result, extraMeta) => ({
      jsonrpc: "2.0", id,
      result: modern ? { ...result, resultType: "complete", _meta: { [SERVER_INFO]: SERVER, ...extraMeta } } : result,
    });
    if (modern) {
      const version = meta[PROTOCOL_VERSION];
      if (!isNonemptyString(version) || !isObject(meta[CLIENT_CAPABILITIES])
        || (meta[CLIENT_INFO] !== undefined && !isImplementation(meta[CLIENT_INFO]))) return invalidParams();
      if (version !== MODERN_VERSION) {
        if (!/^\d{4}-\d{2}-\d{2}$/u.test(version)) return invalidParams();
        return jsonRpcError(id, -32022, "Unsupported protocol version.", {
          supported: [MODERN_VERSION], requested: version,
        });
      }
    }

    switch (method) {
      case "initialize":
        if (modern || legacyVersion) return jsonRpcError(id, -32600, "Unexpected initialize request.");
        if (!paramsHaveOnly(params, ["protocolVersion", "capabilities", "clientInfo"])
          || !isNonemptyString(params.protocolVersion) || !isObject(params.capabilities)
          || !isImplementation(params.clientInfo)) return invalidParams();
        legacyVersion = LEGACY_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : LEGACY_VERSIONS[0];
        return respond({ protocolVersion: legacyVersion, capabilities: structuredClone(capabilities), serverInfo: SERVER,
          ...(instructions === undefined ? {} : { instructions }) });
      case "server/discover":
        if (!paramsHaveOnly(params, [])) return invalidParams();
        return respond({ supportedVersions: [MODERN_VERSION], capabilities: structuredClone(capabilities),
          ...(instructions === undefined ? {} : { instructions }), ...NO_CACHE });
      case "ping":
        return paramsHaveOnly(params, []) ? respond({}) : invalidParams();
    }

    if (method.startsWith("notifications/")) return jsonRpcError(id, -32601, "Method not found.");
    if (!modern && !initialized) return jsonRpcError(id, -32000, "MCP session is not initialized.");
    const cachedResult = (result) => respond(modern ? { ...result, ...NO_CACHE } : result);
    const listResult = (result) => (
      paramsHaveOnly(params, ["cursor"]) && params.cursor === undefined ? cachedResult(result) : invalidParams()
    );
    const resourceNotFound = () => jsonRpcError(id, modern ? -32602 : -32002, "Resource not found.");
    let operation;
    switch (method) {
      case "tools/list":
        return listResult({ tools: structuredClone([...toolEntries.values()]) });
      case "resources/list":
        return listResult({ resources: structuredClone([...resourceEntries.values()]) });
      case "resources/templates/list":
        return listResult({ resourceTemplates: [] });
      case "tools/call": {
        if (!paramsHaveOnly(params, ["name", "arguments"]) || !isNonemptyString(params.name)
          || (params.arguments !== undefined && !isObject(params.arguments))) return invalidParams();
        const tool = toolEntries.get(params.name);
        if (!tool) return invalidParams("Unknown tool.");
        const args = params.arguments ?? {};
        if (!matchesSchema(tool.inputSchema, args)) {
          return respond(toolError("Tool arguments do not match the input schema.", "INVALID_ARGUMENTS", tool.outputSchema));
        }
        operation = async (signal) => {
          let value;
          try {
            value = await call(params.name, args, { signal, requestId: id });
          } catch (error) {
            const { message: text, code } = publicError(error, "Tool call failed.");
            return respond(toolError(text, code, tool.outputSchema));
          }
          if (!isObject(value) || !isJson(value) || (tool.outputSchema && !matchesSchema(tool.outputSchema, value))) {
            return jsonRpcError(id, -32603, "Invalid tool result.");
          }
          const serialized = JSON.stringify(value);
          return respond({ content: [{ type: "text", text: serialized }], structuredContent: JSON.parse(serialized) });
        };
        break;
      }
      case "resources/read":
      case "resources/subscribe":
      case "resources/unsubscribe": {
        if (modern && method !== "resources/read") return jsonRpcError(id, -32601, "Method not found.");
        if (!paramsHaveOnly(params, ["uri"]) || !isResourceUri(params.uri)) return invalidParams();
        const resource = resourceEntries.get(params.uri);
        if (!resource) return resourceNotFound();
        if (method === "resources/subscribe") {
          legacySubscriptions.add(resource.uri);
          onSubscribe?.(resource.uri);
          onSubscriptionsChanged?.();
          return respond({});
        }
        if (method === "resources/unsubscribe") {
          if (legacySubscriptions.delete(resource.uri)) onSubscriptionsChanged?.();
          return respond({});
        }
        operation = async (signal) => {
          try {
            const value = await readResource(resource.uri, { signal });
            if (!isObject(value) || !isJson(value)) return jsonRpcError(id, -32603, "Invalid resource result.");
            return cachedResult({ contents: [{
              uri: resource.uri, mimeType: resource.mimeType ?? "application/json", text: JSON.stringify(value),
            }] });
          } catch (error) {
            const { message: text, code } = publicError(error, "Resource read failed.");
            if (code === -32602 || code === -32002) return resourceNotFound();
            return jsonRpcError(id, -32603, text, code === undefined ? undefined : { code });
          }
        };
        break;
      }
      case "subscriptions/listen": {
        if (!modern) return jsonRpcError(id, -32601, "Method not found.");
        if (!paramsHaveOnly(params, ["notifications"]) || !isObject(params.notifications)) return invalidParams();
        const { resourceSubscriptions, ...listChanges } = params.notifications;
        if ((resourceSubscriptions !== undefined && (!Array.isArray(resourceSubscriptions)
          || !resourceSubscriptions.every(isResourceUri)))
          || Object.entries(listChanges).some(([key, value]) => (
            !["toolsListChanged", "resourcesListChanged", "promptsListChanged"].includes(key) || typeof value !== "boolean"
          ))) return invalidParams();
        if (subscriptionStreams.size >= MAX_SUBSCRIPTIONS) return jsonRpcError(id, -32603, "Too many subscriptions.");
        const uris = new Set((resourceSubscriptions ?? []).filter((uri) => resourceEntries.has(uri)));
        const subscriptionMeta = { [SUBSCRIPTION_ID]: id };
        const completed = await new Promise((resolve) => {
          const entry = { uris, finish(graceful) { subscriptionStreams.delete(id); resolve(graceful); } };
          subscriptionStreams.set(id, entry);
          try {
            publish("notifications/subscriptions/acknowledged", {
              _meta: subscriptionMeta,
              notifications: resourceSubscriptions === undefined || typeof readResource !== "function"
                ? {} : { resourceSubscriptions: [...uris] },
            });
            for (const uri of uris) onSubscribe?.(uri);
          } catch {
            entry.finish(false);
          }
        });
        return completed ? respond({}, subscriptionMeta) : null;
      }
      default:
        return jsonRpcError(id, -32601, "Method not found.");
    }

    if (runningCalls >= MAX_CONCURRENT_CALLS) return jsonRpcError(id, -32603, "Too many active requests.");
    const controller = new AbortController();
    const callSignal = transportSignal ? AbortSignal.any([controller.signal, transportSignal]) : controller.signal;
    inFlight.set(id, controller);
    runningCalls += 1;
    const finished = Promise.resolve().then(() => {
      if (!callSignal.aborted) return operation(callSignal);
    }).catch(() => jsonRpcError(id, -32603, "Internal error.")).finally(() => { runningCalls -= 1; });
    const cancelled = new Promise((resolve) => callSignal.addEventListener("abort", () => resolve(null), { once: true }));
    const response = await Promise.race([finished, cancelled]);
    if (inFlight.get(id) === controller) inFlight.delete(id);
    return callSignal.aborted ? null : response;
  }

  // Streamable HTTP clients may open the event stream after subscribing.
  function resumeSubscriptions() {
    if (!closed) for (const uri of legacySubscriptions) onSubscribe?.(uri);
  }
  return { handle, notify, close, resumeSubscriptions, isSubscribed };
}

/**
 * @param {SessionOptions & {
 *   input?: import("node:stream").Readable, stdin?: import("node:stream").Readable,
 *   output?: import("node:stream").Writable, stdout?: import("node:stream").Writable,
 *   signal?: AbortSignal, onSession?: (session: ReturnType<typeof createMcpSession>) => void,
 * }} options
 */
export async function runStdio(options = {}) {
  const {
    input = options.stdin ?? process.stdin,
    output = options.stdout ?? process.stdout,
    signal, onSession,
  } = options;
  const pending = new Set();
  const buffer = Buffer.alloc(MAX_FRAME_BYTES);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let length = 0;
  let oversized = false;
  let stopped = false;
  let inputEnded = false;
  let transportError;
  let lastWrite = Promise.resolve();
  let releaseDrain;

  function stop() {
    stopped = true;
    releaseDrain?.();
    input.destroy();
  }

  function outputFailed() {
    transportError = new Error("MCP output stream failed.");
    stop();
  }

  function send(message) {
    if (stopped || output.destroyed) return;
    let frame = JSON.stringify(message) + "\n";
    let bytes = Buffer.byteLength(frame);
    if (bytes > MAX_OUTPUT_BYTES) {
      if (!Object.hasOwn(message, "id")) return;
      frame = JSON.stringify(jsonRpcError(message.id, -32603, "MCP response is too large.")) + "\n";
      bytes = Buffer.byteLength(frame);
    }
    if (output.writableLength + bytes > MAX_OUTPUT_BYTES) {
      outputFailed();
      return;
    }
    lastWrite = new Promise((resolve) => {
      try {
        output.write(frame, (error) => {
          if (error) outputFailed();
          resolve();
        });
      } catch {
        outputFailed();
        resolve();
      }
    });
  }

  const session = options.createSession ? options.createSession(send) : createMcpSession({ ...options, send });
  function finishFrame() {
    let message;
    try {
      if (oversized) {
        send(jsonRpcError(null, -32700, "MCP message is too large."));
        return;
      }
      if (length === 0) return;
      message = JSON.parse(decoder.decode(buffer.subarray(0, length)));
    } catch {
      send(jsonRpcError(null, -32700, "Parse error."));
      return;
    } finally {
      length = 0;
      oversized = false;
    }
    const work = session.handle(message)
      .then((response) => { if (response !== null) send(response); })
      .catch(() => send(jsonRpcError(isId(message?.id) ? message.id : null, -32603, "Internal error.")))
      .finally(() => pending.delete(work));
    pending.add(work);
  }

  function drain() {
    releaseDrain?.();
  }

  function endInput() {
    inputEnded = true;
    drain();
  }

  input.on("end", endInput);
  output.on("drain", drain);
  output.on("error", outputFailed);
  output.on("close", outputFailed);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    onSession?.(session);
    if (signal?.aborted) stop();
    for await (const chunk of input) {
      if (stopped) break;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let start = 0;
      while (start < bytes.length && !stopped) {
        const newline = bytes.indexOf(0x0a, start);
        const end = newline === -1 ? bytes.length : newline;
        if (!oversized && length + end - start <= MAX_FRAME_BYTES) {
          bytes.copy(buffer, length, start, end);
          length += end - start;
        } else {
          oversized = true;
        }
        start = end + 1;
        if (newline === -1) continue;
        finishFrame();
        // Yield between frames so resolved requests can write and release their slots.
        await Promise.resolve();
        if (output.writableNeedDrain && !stopped && !inputEnded) {
          await new Promise((resolve) => { releaseDrain = resolve; });
          releaseDrain = undefined;
        }
      }
    }
  } catch {
    if (!stopped) transportError = new Error("MCP input stream failed.");
  } finally {
    session.close();
    await Promise.allSettled(pending);
    // A closed stdin is the shutdown signal. Give the final response time to flush.
    let timeout;
    await Promise.race([
      lastWrite,
      new Promise((resolve) => { timeout = setTimeout(resolve, 1000); timeout.unref(); }),
    ]);
    clearTimeout(timeout);
    signal?.removeEventListener("abort", stop);
    input.off("end", endInput);
    output.off("close", outputFailed);
    output.off("error", outputFailed);
    output.off("drain", drain);
  }
  if (transportError) throw transportError;
}
