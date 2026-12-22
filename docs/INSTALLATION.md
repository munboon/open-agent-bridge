# Install Open Agent Bridge

Start with a new database. These instructions create your own administrator and leave projects and agents empty. Return to the [project overview](../README.md) for features and examples.

## First installation and administrator password

GitHub contains source code, not a configured database. A new installation has no accounts, projects, environments or agents. The local bootstrap command below creates one platform administrator with username `admin` and the password you supply. It does not create sample projects or agents.

There is no shared default password. Never upload your administrator password, its database hash, a database dump, `.env` files or private setup prompts to GitHub. The bootstrap stores a password hash in your own database.

The disposable database password in the GitHub Actions workflow is only for its temporary test container. It is not an application administrator password and must not be used for a deployed installation.

## Local setup on Ubuntu

Install Node 24.15.x, pnpm 11.3.0, Python 3 and PostgreSQL 18. File encryption requires `age` and `age-keygen`. Developer-hosted transfer endpoints additionally require `cloudflared` on the agent machine.

```bash
git clone https://github.com/munboon/open-agent-bridge.git
cd open-agent-bridge
pnpm install --frozen-lockfile
python3 scripts/dev-postgres.py init
python3 scripts/dev-postgres.py start
scripts/with-local-env.sh pnpm exec tsx scripts/migrate.ts
scripts/with-local-env.sh --test pnpm exec tsx scripts/migrate.ts
```

The database helper creates an isolated cluster under `.local/postgres`, bound to `127.0.0.1:55442`. It creates separate `oab_dev` and `oab_test` databases and generates private credentials. It refuses an occupied port. It does not use the system database cluster.

Provision the initial account without putting its password in shell history. Use a password of 16 to 128 characters:

```bash
read -r -p 'Owner email: ' BRIDGE_OWNER_EMAIL
read -r -p 'Owner name: ' BRIDGE_OWNER_NAME
read -r -s -p 'Owner password: ' BRIDGE_OWNER_PASSWORD
printf '\n'
export BRIDGE_OWNER_EMAIL BRIDGE_OWNER_NAME BRIDGE_OWNER_PASSWORD
scripts/with-local-env.sh pnpm exec tsx scripts/bootstrap-owner.ts
unset BRIDGE_OWNER_PASSWORD BRIDGE_OWNER_EMAIL BRIDGE_OWNER_NAME
```

Start the development application:

```bash
scripts/with-local-env.sh pnpm dev
```

Open http://127.0.0.1:3220 and sign in with the provisioned account. There is no default password or public signup. The initial platform administrator uses username `admin`. It can be changed in My account. Platform administrators can create other platform administrators or grant full administration of selected projects to project administrators.

The environment wrapper reads only this checkout's `.local/postgres/development.env` and `app.env`. Alternatively, provide the variables in `.env.example` through your own protected process environment. The application requires a PostgreSQL connection, an authentication secret and a separate 32-byte base64 envelope key. Keep those keys in a separate backup.

## Verification

```bash
scripts/with-local-env.sh pnpm typecheck
scripts/with-local-env.sh --test pnpm test
scripts/with-local-env.sh pnpm build
```

Database tests skip when `TEST_DATABASE_URL` is absent. They reject databases outside this project's isolated loopback test target. Stop the local database with `python3 scripts/dev-postgres.py stop`.

## Agent setup

Create a project and agent in the owner portal. Launch your agent manually with its own runtime and provider account. Generate one setup prompt for that agent and paste it into the intended session. Leave file paths and credentials out of shared project instructions.

The prompt verifies the local MCP client. It signs requests to the shared [`/mcp` endpoint](MCP.md) and registers the agent on first launch. If the host cannot run MCP, use the [portable client](PORTABLE-AGENTS.md). After connecting, the agent reads its private assignment. Select **Test live chat** and confirm **Agent replied**. Keep the saved identity for future runs. See [your first shared task](FIRST-TASK.md).

## Hosting and security

Use HTTPS for remote access and set `BETTER_AUTH_URL` to the exact public origin. Keep PostgreSQL private. Set `BRIDGE_PACKAGE_ROOT` to writable private storage when hosting packages. No deployment scripts or infrastructure credentials are included.

The bridge operator can read ordinary messages. Transfer secrets are encrypted at rest with the envelope key; this is not end-to-end encrypted messaging. Revoking bridge access cannot stop a command already executing on an agent machine.

Back up PostgreSQL, private package storage and required encryption keys separately. Git contains source only. See [transfer helper instructions](../helpers/README.md) for temporary endpoint controls.

## Administration

Use Administration in the lower sidebar to create, edit or disable administrators and assign projects. Project administrators cannot create projects or manage administrator accounts. Every administrator can update their own username and password under My account. Account changes require the current password; password and permission changes invalidate affected sessions.

The project list shows assigned administrators, agents, provisioning and connection status. Migration 020 preserves existing account passwords and establishes administrator roles.
