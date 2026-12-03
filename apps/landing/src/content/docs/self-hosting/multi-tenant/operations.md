---
title: "Operations"
description: "Back up, upgrade, roll back, rotate secrets, read logs and check health of a multi-tenant Maple stack."
group: "Multi-tenant self-hosting"
order: 6
---

All commands run from `maple/deploy/docker` on the server.

## Health and logs

```bash
docker compose ps                         # every service should be running / healthy
curl -s https://api.maple.example.com/health               # OK
curl -s https://auth.maple.example.com/realms/maple | head -c 80   # {"realm":"maple",...
docker compose logs -f maple ingest       # follow the API runtime and the OTLP gateway
docker compose logs --since 1h keycloak scraper
```

If the API host answers `502`, the `maple` runtime was probably stopped by the out-of-memory killer. Check with `dmesg | grep -i "killed process"`, then `docker compose restart maple` and give the host more RAM.

## What to back up

| What | Why | How |
|---|---|---|
| Postgres (Maple control plane **and** the Keycloak database) | Organizations, members, keys, sessions, users | `pg_dumpall` |
| `clickhouse-data` volume | All telemetry | Stop ClickHouse or snapshot the volume |
| `maple-state` volume | The runtime's local state (queues, KV, R2, Workflow state) | Volume copy |
| `ingest-wal` volume | Telemetry accepted but not yet written | Volume copy |
| `.env` | Secrets | Copy to a safe place |

Without the two `MAPLE_INGEST_KEY_*` values from `.env`, encrypted secrets in Postgres are unreadable, so a database backup without `.env` is not enough.

```bash
# Postgres: logical dump of everything (both databases and the roles)
docker compose exec -T postgres pg_dumpall -U maple | gzip > backup-$(date +%F).sql.gz

# A volume: archive it while its service is stopped
docker compose stop clickhouse
docker run --rm -v maple-selfhost_clickhouse-data:/v -v "$PWD":/b alpine \
  tar czf /b/clickhouse-$(date +%F).tgz -C /v .
docker compose start clickhouse
```

The volume prefix is the compose project name (`maple-selfhost`). Check with `docker volume ls`. To restore a dump into an empty Postgres: `gunzip -c backup.sql.gz | docker compose exec -T postgres psql -U maple -d postgres`.

## Upgrade

```bash
cp .env ~/maple-env-$(date +%F) && chmod 600 ~/maple-env-$(date +%F)
docker compose exec -T postgres pg_dumpall -U maple | gzip > pre-upgrade-$(date +%F).sql.gz
git fetch origin && git merge origin/selfhost     # or: git pull
./scripts/gen-secrets.sh                   # adds any newly required secrets
docker compose build
docker compose up -d
./scripts/bootstrap.sh it-admin@example.com   # re-applies Keycloak settings, safe to repeat
./scripts/smoke-test.sh
```

- Database migrations run when the `maple` container starts.
- Per-organization ClickHouse schema updates are applied from **Settings, Data platform** in each organization.
- Build while the old stack keeps running; downtime is roughly the `maple` restart. After an upgrade that changes the session system, every SSO user signs in once more.
- Merging newer upstream Maple: `git fetch upstream && git merge upstream/main`, then the same build and `up -d`.

### Upgrading to the 0.4.0 base

Checked on a copy of a running stack with data: all new database migrations applied and no rows were lost. Before you upgrade:

- **Root password.** The API refuses to start with `MAPLE_ROOT_PASSWORD` shorter than 16 characters or a known placeholder (`change-me`, `password`, `admin`, ...). Check yours: `grep -c '^MAPLE_ROOT_PASSWORD=.\{16,\}' .env` should print `1`. Generated passwords are 64 characters and pass.
- **New secret.** Run `scripts/gen-secrets.sh`: it appends `MAPLE_SESSION_SIGNING_SECRET` (it replaces the older `MAPLE_SESSION_SECRET`, which you can delete from `.env`). Session tokens are signed from a new derived key, so **everyone signs in once more**.
- **Rebuild the images.** The `maple` container now starts alchemy under Bun (the status Worker imports font files that Node cannot load), so a stale image fails to start with `Unknown file extension ".ttf"`. Rebuild with `docker compose build maple caddy scraper`.
- **Disk.** A rebuild needs roughly 10 GB free for Docker (`docker system df`). If it fills, `docker builder prune -af` only removes build cache.

### Upgrading to the retention release

Adds per-org [data retention](/docs/self-hosting/multi-tenant/data-retention): one new Postgres table (applied when `maple` starts, nothing is removed) and four optional env vars. With none of them set and no retention saved in the panel, nothing is ever deleted, so the upgrade changes no data by itself.

```bash
cd ~/maple/deploy/docker            # your checkout
cp .env ~/maple-env-$(date +%F) && chmod 600 ~/maple-env-$(date +%F)
docker compose exec -T postgres pg_dumpall -U maple | gzip > pre-upgrade-$(date +%F).sql.gz
git fetch origin && git merge origin/selfhost
./scripts/gen-secrets.sh            # appends only what is missing
docker compose build maple scraper  # retention runs in both
docker compose up -d
./scripts/smoke-test.sh
chmod +x scripts/retention-emergency.sh
./scripts/retention-emergency.sh status   # per-org and per-table disk use
```

Optional, in `.env` (blank means off). Recreate with `docker compose up -d maple scraper` after editing:

| Variable | Meaning |
|---|---|
| `MAPLE_RETENTION_MAX_DAYS` | Ceiling on the days an org can keep |
| `MAPLE_RETENTION_MAX_BYTES` | Ceiling on one org's size, in bytes |
| `MAPLE_CLICKHOUSE_MIN_FREE_PERCENT` | Free-disk guard: below this, the sweep drops the oldest days across all orgs. Try `15` |
| `MAPLE_RETENTION_SWEEP_MINUTES` | Sweep interval, default 60 |

### Upgrading to the system log TTL release

ClickHouse's own `system.*_log` tables now keep 3 days ([details](/docs/self-hosting/multi-tenant/data-retention#clickhouse-system-logs)). Before this they grew forever and could be most of the ClickHouse volume. Organization data is not touched.

```bash
cd ~/maple/deploy/docker
git fetch origin && git merge origin/selfhost
docker compose up -d clickhouse                     # restarts it with the new config
./scripts/retention-emergency.sh status             # old tables now show as <name>_0
./scripts/retention-emergency.sh truncate-system-logs
```

Your data stays in the existing volumes: do **not** run `docker compose down -v`. If the disk is already tight, run `docker system df` first and free build cache with `docker builder prune -af` (it never touches volumes). Retention deletes only when an admin saves a limit in **Settings, Data platform** or you set the guard; it drops whole days and never today's data.

### Upgrading to the 0.6.2 base

Checked on a copy of a running stack with data: every new database migration applied (including three upstream ones dated before ours, which still run), and the smoke test passed. Before you upgrade:

- **Disk.** Rebuilding every image needs about 15 GB free for Docker. Check `docker system df`; `docker builder prune -af` frees build cache and never touches volumes.
- **Org id override.** `MAPLE_ORG_ID_OVERRIDE` must be unset on a multi-tenant stack: set, it puts every session in one org. `grep -c '^MAPLE_ORG_ID_OVERRIDE=.' .env` should print `0`.
- **Warehouse passwords saved before 2026-11-17.** Those were sealed in an older format that Maple no longer opens for this setting, so that org's reads and alerts fail with `Failed to decrypt ClickHouse password`. List them:

  ```bash
  docker compose exec -T postgres psql -U maple -d maple -tAc \
    "SELECT org_id FROM org_clickhouse_settings WHERE ch_password_ciphertext LIKE 'v2.%'"
  ```

  For each org it prints, give its ClickHouse user a new password and save it again (the old one cannot be read back, and **Leave blank to keep the current password** keeps the unreadable one):

  ```bash
  . ./.env; pw=$(openssl rand -hex 24); db=org_$(echo <org-id> | tr - _)
  docker compose exec -T clickhouse clickhouse-client --user admin --password "$CLICKHOUSE_ADMIN_PASSWORD" \
    -q "ALTER USER \`$db\` IDENTIFIED BY '$pw'"
  echo "$pw"
  ```

  Then, signed in as IT and switched to that org, open **Settings, Data platform**, keep the URL, user and database, paste the new password and choose **Save and test**.

```bash
cd ~/maple/deploy/docker
cp .env ~/maple-env-$(date +%F) && chmod 600 ~/maple-env-$(date +%F)
docker compose exec -T postgres pg_dumpall -U maple | gzip > pre-upgrade-$(date +%F).sql.gz
git fetch origin && git merge origin/selfhost
./scripts/gen-secrets.sh
docker compose build                # every image changes in this release
docker compose up -d
./scripts/smoke-test.sh
```

What changes for people:

- **Permissions.** Roles are now permission sets. A member's session holds a member's permissions; only admins manage members, the warehouse connection and retention, and IT keeps everything.
- **Deleting an organization** is IT's alone (the **Admin** page, **Organizations**). An org admin can no longer delete their own organization from its settings.
- **CLI and MCP logins** check the approver's current role, so someone demoted or signed out cannot approve one with an older session.

## Roll back

1. `git checkout <previous commit>` and `docker compose build && docker compose up -d`.
2. Tables added by a newer version are harmless to an older one.
3. Settings that `bootstrap.sh` changed in Keycloak (themes, client URLs, default roles) are not reverted by a rebuild. Revert them in Keycloak by hand if needed.
4. If data is damaged, restore the `pg_dumpall` dump taken before the upgrade.

## Rotating secrets

| Secret | Effect and procedure |
|---|---|
| `MAPLE_INGEST_KEY_ENCRYPTION_KEY`, `MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY` | **Do not change.** Encrypted secrets and every ingest key stop working |
| `MAPLE_ROOT_PASSWORD` | Edit `.env`, `docker compose up -d maple`. Root sessions end. The session key is salted with the root password, so **all** users are signed out |
| `MAPLE_SESSION_SIGNING_SECRET` | Edit `.env`, `docker compose up -d maple`. All Maple sessions end; everyone signs in again |
| `SD_INTERNAL_TOKEN` | Must match in `maple` and `scraper`: `docker compose up -d maple scraper` |
| `ELECTRIC_SECRET` | Must match in `electric` and `maple`: `docker compose up -d electric maple` |
| `INTERNAL_SERVICE_TOKEN`, `SANDBOX_INTERNAL_SERVICE_TOKEN`, `MAPLE_SHARE_TOKEN_HMAC_KEY` | Edit `.env`, `docker compose up -d maple`. Existing share links stop working when the HMAC key changes |
| `MAPLE_OIDC_ADMIN_CLIENT_SECRET` | Change the client secret in Keycloak (client `maple-admin`, Credentials) and `.env` together, then `docker compose up -d maple` |
| `KEYCLOAK_ADMIN_PASSWORD` | See the Keycloak admin account steps below |
| `POSTGRES_PASSWORD`, `CLICKHOUSE_ADMIN_PASSWORD` | The value is also stored inside the databases once they exist, so editing `.env` alone breaks the stack. Change the password in the database (`ALTER USER`) first, then `.env`, then recreate dependent services. Not tested here |

Rotate an organization's ingest keys from **Settings, Ingestion** (admins).

## Disk full

If the ClickHouse disk fills up, run `scripts/retention-emergency.sh status`, then `truncate-system-logs` and `free --target-free-percent 15` from `deploy/docker`. It works with the rest of the stack down. The commands, safety checks and the full-disk fallback are in [Data retention](/docs/self-hosting/multi-tenant/data-retention#disk-full-emergency). Setting `MAPLE_CLICKHOUSE_MIN_FREE_PERCENT` makes the hourly sweep do the same automatically.

## Keycloak admin account

The first admin (`KEYCLOAK_ADMIN_USER` / `KEYCLOAK_ADMIN_PASSWORD`) is a **temporary** account, meant for bootstrapping. Its password also sits in `.env`. Replace it:

1. Reach the admin console (see [Troubleshooting](/docs/self-hosting/multi-tenant/troubleshooting#keycloak-admin-404-behind-caddy)) and sign in with the `.env` admin.
2. In realm **master**, Users, **Add user**: your own admin with a password and 2FA, then Role mapping, **admin**.
3. Sign in as the new admin and delete the temporary `admin` user.
4. Put the new username and password into `.env`. `bootstrap.sh` signs in with them when you run it again.

## Deleting and moving organizations

- Deleting an organization is **permanent**. It drops the org's ClickHouse database and user and all its Postgres rows. The id can then be used by a new, empty organization.
- To move an organization to its own server later, deploy the same stack there and copy the org's Postgres rows and its `org_<id>` ClickHouse database. The org id, users (Keycloak `sub`) and keys stay the same.
