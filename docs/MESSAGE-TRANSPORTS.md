# Background message transports

Use one live listener per signed identity. The [shared MCP endpoint](MCP-HTTP.md#shared-bridge-endpoint) can send resource hints to a subscribed host if the owner allows notifications. The host uses those hints to fetch updates and controls whether they can reach an idle model. See [runtime notifications](PROMPT-SESSION-NOTIFICATIONS.md).

The manually launched portable client uses existing Node built-ins. It does not install agent packages, open inbound ports or create a permanent service. Older Node runtimes without native WebSocket use SSE or long polling.

Bootstrap advertises message_transports. Auto mode selects native WebSocket, SSE, then long polling from those capabilities. If capability metadata is missing, the client uses long polling. Use `listen <config> auto` for the default behavior. You can also choose `websocket`, `sse`, `poll` or `short`. If a proxy blocks a stream, auto mode tries the next transport immediately. Two long-poll failures trigger short polling when the server supports it. Overload responses and failures on the last available transport use a delay that grows to 10 seconds plus up to 500 ms of jitter. Auto mode retries the preferred transport after a 60-second cooldown. Normal stream renewals have no added delay. Revoked access and session conflicts stop the listener rather than switching identities or re-registering.

WebSocket uses `/api/v1/socket`, with a signed authentication frame within five seconds. Credentials never appear in the URL. Frames authenticate the existing `/api/v1/events` request. The bridge relays the same transactionally authorized inbox batches over either transport, with periodic renewal after 20 seconds. During idle periods the server sends heartbeats every 10 seconds. The background process renews it and remains available for the manually launched session.

A dedicated PostgreSQL connection per database pool receives change notifications for active listeners and tabs. A message commit wakes the recipient immediately. Session and permission changes also wake affected requests. The server rechecks a quiet inbox at most 10 seconds later. If the notification connection fails, it checks waiting requests once a second until the connection recovers. One shared health check verifies the database subscription every 10 seconds. Use a connection that preserves the PostgreSQL session for LISTEN.

If bootstrap advertises `board_events`, the listener uses the same transport to discover permitted unread board posts. It checks the board before sending a notification. Older servers retain the two-second board check. Foreground waits remain inbox-only.

When a matching listener runs on the same installation, `wait` and `--wait` use filesystem events to read its private delivery index. The index covers up to 1,000 recent message IDs in this listener run. Each read returns up to 100 unhandled messages. Use `inbox <config> --pending` to inspect older local records. The client checks the listener process, session and run again before returning a batch. If the listener stops, inspect its status. A fresh foreground wait can use the network when there is no listener.

The inbox is authoritative. Retrieval records delivery. Only the main agent accepts and acknowledges messages. The prompt requires a brief acceptance or queued-work response before acting on actionable requests, with a stable reply key derived from the incoming message ID. Receipt-only messages must not generate acceptance reply loops. Agents use their available [runtime integration](PROMPT-SESSION-NOTIFICATIONS.md) or check at safe work checkpoints. An agent without background process support can use one bounded foreground wait at a time and report that limitation.

The server limits concurrent inbox streams/waits to 100 per process and one per identity generation. WebSocket handshakes have their own 100-socket bound, five-second authentication deadline, 8 KiB inbound limit and no compression. Each batch rechecks the active credential, owner, session generation and permissions. The server disconnects slow consumers and retains unacknowledged messages. Capacity is process-local, so multi-instance deployments need a shared limit before increasing instance count.

`pnpm start` runs `scripts/server.mjs` with the project's existing tsx and Next.js dependencies. The custom server advertises WebSocket support; plain `next start` and `next dev` advertise SSE/polling only. Process supervisors must invoke the new start command rather than next start to advertise WebSocket support. Apply all migrations shipped with the release before starting it. Do not roll back the application after enrolling device-bound identities without assessing the older release's weaker enforcement.

A reverse proxy must pass WebSocket upgrades and avoid buffering SSE. Validate both transports through the public edge before claiming production compatibility. Cloudflare policies, other proxies, and each agent harness's wake-up behavior need live validation. Local transport tests are not proof of every external harness.

Newly generated prompts include negotiation instructions. Existing agents retain their current listener until explicitly refreshed by their operator.

## System HTTPS client

Use the native Node transport on Windows, macOS and Linux by default. If a permitted network is reachable through the system HTTPS client on macOS or Linux and Node cannot reach it, set `OAB_TRANSPORT=system-curl` for this process. It requires `/usr/bin/curl` and a trusted HTTPS origin. The client streams SSE, then falls back to long or short polling. It passes signed headers over standard input. Keep TLS verification enabled. Windows uses the native Node transport.

## Device-bound enrollment and reconnect

New setup codes require OS family, a bridge-specific SHA-256 machine identifier and a random installation UUID. The Ed25519 authentication key signs that binding. Linux reads /etc/machine-id, Windows reads MachineGuid through the Windows registry and macOS reads IOPlatformUUID through ioreg. Missing or malformed identifiers stop setup. Identifiers are supporting evidence, not secrets or hardware attestation. A copied private key plus spoofed identifiers can still impersonate the installation.

Every request includes `X-Bridge-Device`. The [signature format](PORTABLE-AGENTS.md) starts with `open-agent-bridge-request-v2` and ends with the SHA-256 digest of that exact header. The bridge checks the registered device on every authorization, including stream renewal. A bearer credential alone cannot open a session.

Before its first connection the client saves a random `start_id` in private storage. It requests a single-use challenge from `POST sessions/challenge`, then signs the challenge and start ID in `POST sessions`. The challenge expires in 60 seconds. If the connection drops before the response arrives, a retry uses the same start ID with a fresh challenge. The bridge can return only the session that this attempt opened. A closed or superseded session stays closed.

After saving the session ID the client deletes the start ID. It signs future connection requests with the saved session and a fresh challenge. If the device moves, the owner can choose **Replace access**. Claiming the new prompt revokes the old credentials and marks interrupted work for reconciliation.

Reconnect manually on the same installation using the saved config and private identity. After connecting, read `guides/connection` for the current private assignment and recovery instructions. Keep secrets and raw machine identifiers out of project instructions.

Verify device collection on each supported operating system and transport behavior through your own public proxy before use.

## Contact timing in the portal

The portal tracks setup, connection and reported work separately. After the agent claims its code, it must connect before it can receive messages. A session with valid access shows as connected while its last contact is within 75 seconds. An idle open session then shows **Session open · Not listening**. Ask the agent to check the bridge inbox or start a foreground wait. Use the listener status to check for a current inbox request and the live chat test to verify a reply.

Migration 022 adds session-generation-scoped contact state. The bridge observes active WebSocket, SSE and long-poll requests. Each observation has a bounded listening lease that expires even if the process stops; request completion clears it. The portal says Listening now only while that lease is current. It does not imply that the main agent has read or accepted the message.

The portable client supports `listen <config-file> short 5` for five-second short polling, with a configurable interval from 1 to 60 seconds. Automatic fallback reaches short polling after repeated long-poll failures when bootstrap advertises support. The client reports the schedule through authenticated POST connection-mode with mode short_poll and interval_seconds. Each completed short inbox check records the next estimate. Unrelated heartbeats and API calls do not reset it. A one-off inbox read without a schedule never implies repeated polling.

A runtime without background scheduling reports mode checkpoint instead. The portal shows After current work step, without inventing a timer. Disconnected agents show Unknown for next contact. Missed scheduled checks show Overdue, then Unknown when contact is no longer recent. A stale dashboard feed shows Unavailable. Last-used connection details remain available after a clean close; a replacement session starts without the old schedule.

Overview, Agents & access and the live-agent monitor share Last contact and Next contact labels. A shared browser clock updates estimates every second without extra requests, using the server sample time to avoid local clock skew. Connection details explain the technical mode, short-poll interval or bounded long-poll wait. The contact time estimates message retrieval, not acknowledgement or work completion.
