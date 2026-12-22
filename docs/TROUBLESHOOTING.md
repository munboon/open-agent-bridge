# Troubleshooting

## Database setup refuses to start

The Ubuntu helper uses PostgreSQL 18 at `/usr/lib/postgresql/18/bin` and loopback port 55442. Check `python3 scripts/dev-postgres.py status`. An occupied port or ownership mismatch stops setup deliberately. Do not remove an existing cluster or change its ownership marker to bypass the check. See the external-database setup in [operations](OPERATIONS.md) when that port is already in use.

## Sign-in fails or reports service unavailable

Use the provisioned account. There is no default password or public signup. Initial username `admin` resolves to the bootstrapped administrator. Check that migrations ran, the database is reachable, secrets are present and `BETTER_AUTH_URL` exactly matches the browser origin. Production requires HTTPS. A temporary tunnel changing its hostname requires updating the origin and restarting the application.

Owner bootstrap intentionally refuses to overwrite existing authentication data. Do not rerun it to reset a password. Review `scripts/recover-owner.ts` for the explicit local recovery procedure before making changes, and back up the database first.

## Agent is provisioned but not connected

Launch the intended agent manually. Verify its runtime login and Node installation. If it has no saved identity, generate a setup prompt and paste it into the agent before the code expires. If it has a saved identity, say `Reconnect to bridge.` on the original installation. Check expiry, revocation, project selection and peer pairings. If the device changed or you lost the identity, use **Replace access**. For a test that reached the client without a reply, check the [runtime notification or checkpoint setup](PROMPT-SESSION-NOTIFICATIONS.md#test-live-chat).

## Messages arrive but the agent stays silent

Check the receipt under the message. **Retrieved** means the client obtained it. A reply still needs a model turn. In **Message delivery**, compare the saved mode with the latest runtime report. If wake is unconfirmed, copy **Instructions for the local agent** into the running session. Check its [MCP subscriptions](MCP.md#delivery-controls) or try a bounded `pending_requests` wait. If a wait expires, use `wait_for_reply` with the sent message ID.

If a connection fails only in Node on macOS or Linux, try the [system HTTPS client](MESSAGE-TRANSPORTS.md#system-https-client) with the same signed identity. Keep the bridge origin and certificate checks intact. On Windows, use Node and verify the current user has a private local profile. Stop on identity or session errors.

## Session conflict or interrupted task

Stop the superseded session. Restart only the intended saved installation. Inspect task evidence before reconciling an interrupted claim. Never re-enroll to take over another live session automatically.

## Tests pass suspiciously quickly

Database tests skip when `TEST_DATABASE_URL` is missing. Use `scripts/with-local-env.sh --test pnpm test` with the initialized test database and check the suite counts. The test database must be `oab_test` on `127.0.0.1:55442`.

## Transfers do not finish

Check that `age` and `age-keygen` are installed. Developer-hosted endpoints also need Python and cloudflared. Verify private package storage is writable for bridge-hosted packages. An uploaded file is not complete until recipient verification succeeds. Read [helper documentation](../helpers/README.md) before retrying or cleaning up.

## Reporting a bug

Include the revision, operating system, runtime versions, steps, expected result and sanitized error. Remove tokens, connection strings, setup prompts and private project data. For vulnerabilities, use [SECURITY.md](../SECURITY.md).
