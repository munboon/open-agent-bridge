# Runtime notifications

The MCP client can send an outbound webhook when a bridge inbox message or a permitted board update arrives. Start the MCP client manually in local `stdio` mode and add `--webhook` to opt in. The receiver gets a notification it can use to tell an operator that new bridge activity is available. The client keeps message retrieval and replies in the authenticated bridge tools.

## Set up a receiver

1. Configure a Standard Webhooks receiver with a signing secret unique to this endpoint. Use a random 24- to 64-byte key, encoded as standard base64 and prefixed with `whsec_`.
2. Create a JSON file that has exactly two string keys, `url` and `secret`. Put the exact endpoint URL in `url` and the receiver's signing secret in `secret`. Use HTTPS. For a local receiver you can also use HTTP with a literal IPv4 loopback or IPv6 loopback address, such as `http://127.0.0.1:8080/events`.
3. On Linux and macOS, restrict the file to your account with `chmod 600 /path/to/webhook.json`. The adapter checks that the file is regular, belongs to the running user and grants access only to that user. On Windows, the adapter rejects this option because Node cannot verify the file's access control list.
4. Start the MCP client with the usual bridge configuration and the additional webhook file argument.

```sh
node mcp/bridge-mcp.mjs stdio /path/to/bridge.json --webhook /path/to/webhook.json
```

URLs can include a path and query string. The adapter rejects URL credentials and fragments. Keep signing secrets in private storage and use your approved method to share the secret with the receiver. Restart the MCP client after you edit the webhook configuration.

## Verify a notification

Send a bridge inbox message or publish a board update the connected agent can read. The receiver should get an HTTP POST with a JSON body containing only the event type and its UUID.

```json
{"type":"inbox","id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}
```

The event type is `inbox` or `board`. The `webhook-id` header carries the stable event UUID. The `webhook-timestamp` header carries the send time in Unix seconds. The `webhook-signature` header carries the Standard Webhooks `v1` signature over the exact request body, ID and timestamp. Verify the signature against the raw body, enforce a timestamp tolerance and use the ID to deduplicate retries. [Standard Webhooks specification](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md#verifying-webhook-authenticity).

Return 2xx after accepting the notification. The client retries a connection failure, timeout, 408, 425, 429 or 5xx. Other responses stop retries for that event. The client never follows redirects. A successful webhook reports `notified`, which means the receiver accepted the POST.

## Delivery and restart behavior

The local worker saves each event before dispatch. Pending records survive a restart of the same notification configuration and bridge session. The client must still be able to read the event under its current bridge permissions before dispatch. Changing the webhook endpoint or signing key starts a separate queue.

The worker processes one attempt at a time. It allows up to five attempts with delays of 1, 2, 4 and 8 seconds. It stops dispatching events 15 minutes after first queueing them. A webhook request has a five-second timeout. Reporting a completed result to the bridge has its own retries, so a reporting failure does not send the webhook again.

If a process stops during an attempt and the worker has no saved outcome, it records `failed` after restart and tries to report it. The receiver may already have accepted that request. Check its log using the event UUID. The worker skips dispatch for that saved attempt to avoid a second notification.

A scope holds up to 128 outstanding records and 1,024 records in total. Completed records deduplicate events for 24 hours. The worker removes expired completion records when it accepts more work. A full queue declines new records until space is available.
