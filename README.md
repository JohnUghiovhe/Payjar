# PayJar

PayJar is a backend-driven wallet and transaction system built around double-entry accounting, idempotent writes, and secure Paystack webhook verification.

## Major updates

- Service logic now persists directly to PostgreSQL via `pg`.
- Financial mutations run inside SQL transactions for consistency.
- Request validation is enforced with `zod`.
- Swagger documentation is available at `/docs` and `/openapi.json`.
- API tests now run with Jest + Supertest + pg-mem.

## Prerequisites

- Node.js 24.22.3 (npm 11.19.1; the project supports Node.js 24 and npm 11)
- PostgreSQL 14+

Use Node Version Manager (nvm) to select the project runtime:

```bash
nvm install 24.22.3
nvm use 24.22.3
```

## Environment variables

Copy `.env.example` to `.env` and fill in a local PostgreSQL connection
string and a Paystack test secret. Never commit actual credentials. The wallet
API refuses to start without a configured Paystack secret.

The legacy wallet routes are not authenticated. Use them only in a private
local development environment until authentication and ownership enforcement
are implemented.

## Run locally

```bash
npm ci --ignore-scripts
npm run build
npm run typecheck
npm start
```

`npm run build` compiles the application into `dist/`. `npm run typecheck`
validates the same source without writing build output. Dependency lifecycle
scripts are disabled during installation; this project does not require them
to build or run.

The server applies pending migrations from `database/migrations` at startup
before serving traffic.

## Database schema and migrations

Schema changes live in `database/migrations`. Each migration runs once and is
recorded in the `schema_migrations` table with its id, SHA-256 checksum, and
applied timestamp.

Migration files use a zero-padded numeric prefix:

- `NNN_description.sql` — portable SQL that runs on PostgreSQL and pg-mem.
- `NNN_description.postgres.sql` — optional PostgreSQL-only add-on. The runner
  applies it after the portable file in the same transaction when PostgreSQL
  features are enabled.

`001_initial_schema.sql` creates the wallet tables and the budgeting tables
(`users`, `budgets`, `budget_periods`, `categories`, `jars`, `jar_allocations`,
`income_sources`, `income_entries`, `expenses`, `commitments`,
`period_jar_summaries`, `rollover_records`, and `audit_events`).
`001_initial_schema.postgres.sql` adds the `btree_gist` extension, the
`budget_periods_no_overlap` exclusion constraint, and the partial unique indexes
for one active budget per user, one active period per budget, unique budget/jar
and income-source names, and one jar per category per budget.

Kobo amounts are stored as `BIGINT`. Ownership is enforced with composite foreign
keys so a period, jar, allocation, expense, summary, or rollover row cannot
reference another user's or another budget's record. Invalid amounts, statuses,
dates, and close snapshots are rejected by `CHECK` constraints.

### Run migrations

Build the project first, then run the migration command:

```bash
npm run build
npm run migrate
```

`npm start` also applies pending migrations during startup. The migration runner
uses a PostgreSQL advisory lock so concurrent application instances do not apply
the same migration twice. The `CREATE EXTENSION` statement requires a role that
can install extensions, or an administrator can install `btree_gist` first.

To create a clean local database from scratch:

```bash
createdb payjar
npm run migrate
```

### Existing databases

The first migration is safe to apply to an existing database: it uses
`CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS`, so existing
wallet rows are preserved. The first successful run records the baseline in
`schema_migrations`.

### Failed migrations and immutability

- Each migration runs inside its own transaction. If it fails, it is rolled back,
  no tracking row is written, and later migrations are not attempted.
- Earlier successful migrations remain applied. Fix the failing migration and run
  the command again.
- Never edit a migration that has already been applied. The runner rejects
  checksum changes; create a new numbered migration instead.
- Do not put `BEGIN`, `COMMIT`, or `CREATE INDEX CONCURRENTLY` inside a migration
  file. The runner manages the transaction.
- Back up production data before running a migration that changes large tables.

## Budgeting repositories

Budgeting data access lives in `src/repositories/budgeting`. Repositories own all
SQL, use parameterised queries, and accept either a `Pool` or a `PoolClient` so
services can group writes in a transaction. They return
camelCase models with kobo amounts as `bigint`; they do not contain budgeting
calculations or period rules.

Repository modules are split by entity: users, budgets, periods, categories,
jars, allocations, income, expenses, commitments, summaries, rollovers, and
audit history, plus idempotency records. Query failures raise `RepositoryError`;
missing required records raise the existing `AppError` with status 404.

`src/services/budgeting.service.ts` coordinates budget persistence and the pure
calculation functions. Multi-record writes run in transactions; budget, income,
and expense creates use user-scoped idempotency keys, and budget/allocation
updates require expected versions to reject stale writes. Income, expenses, and
allocations cannot be changed in closed periods, and archived budgets reject
financial writes. Budget creation/configuration, period lifecycle, allocations,
income entries, expenses, refunds, and rollover revisions write audit records
in the same transaction as the financial change. Audit events include the
affected record, before/after state where applicable, actor, optional reason,
and optional request ID.

Closing a period snapshots net income, expenses, allocations, pool balance, and
jar balances in one transaction. Per-jar policies determine carry-forward versus
release; released funds are added to the next prepared draft period, and
negative balances remain shortfalls. Close/reopen/activate operations are
audited. Reopening requires a reason; re-closing appends revisions and
supersedes prior summaries and rollover records rather than overwriting them.
Audit history is append-only: PostgreSQL rejects updates, deletes, and
truncation of audit events. The repository exposes only insert and read
operations for audit records.

## Test locally

```bash
npm test
npm run test:coverage
```

The default Jest suite runs the portable migrations against pg-mem with
PostgreSQL features disabled. It excludes `tests/integration/` and does not need
a running PostgreSQL instance. pg-mem cannot parse exclusion constraints or
advisory locks and mishandles partial unique indexes on composite-FK parent
tables after an `UPDATE`, so those constraints are covered by the
`.postgres.sql` add-on instead.

`npm run test:coverage` writes reports to `coverage/` (HTML, lcov, JSON, and
terminal text) and enforces the measured baseline floors. See
[`docs/TEST-BASELINE.md`](docs/TEST-BASELINE.md) for baseline measurements,
pg-mem limitations, and the no-unjustified-regression policy.

### PostgreSQL persistence and integration tests

The persistence suite runs service flows against real PostgreSQL, covering the
PostgreSQL-only constraints, real transactions and rollbacks, row locking,
advisory-locked migrations, and append-only audit triggers that pg-mem cannot
emulate. It is excluded from `npm test` and `npm run test:coverage`.

#### Reproducible disposable test environment

`compose.test.yml` defines an isolated PostgreSQL 16 environment:

| Setting | Value |
| --- | --- |
| Image | `postgres:16-alpine` (PostgreSQL 16) |
| Compose project / container | `payjar-test` / `payjar-postgres-test` |
| Database | `payjar_test` only (no `payjar` application database) |
| Host port binding | `127.0.0.1:55432` (IPv4 loopback only) |
| Credentials | Synthetic test-only `postgres` / `postgres` |
| Data volume | Dedicated disposable volume `payjar-test-pgdata` |
| Health check | `pg_isready -h 127.0.0.1 -U postgres -d payjar_test` |

Isolation and safety guarantees:

- **Separate from development:** container `payjar-postgres-test`, volume
  `payjar-test-pgdata`, and Compose project `payjar-test` are distinct from any
  development container such as `payjar-postgres` and its volumes or data.
- **Loopback-only exposure:** PostgreSQL is published only on `127.0.0.1`. The
  lifecycle manager also verifies the live container port binding and fails if
  it is exposed on `0.0.0.0` or any other non-loopback interface.
- **URL guard (PAYJAR-001):** `TEST_DATABASE_URL` (default
  `postgresql://postgres:postgres@127.0.0.1:55432/payjar_test`) must use a
  `postgres:`/`postgresql:` protocol, a loopback host (`127.0.0.1`, `localhost`,
  `[::1]`), and path `/payjar_test`, with no query string or fragment.
- **Live destructive guards:** `resetSchema` and `clearData` check
  `current_database() === 'payjar_test'` and refuse `NODE_ENV=production` before
  issuing any `DROP SCHEMA` or `TRUNCATE`. They never touch another database.
- **Label-guarded cleanup:** `stop`, `down`, and `recreate` refuse to stop or
  remove any container unless it carries both
  `com.payjar.component=postgres-test` and `com.payjar.disposable=true` labels.
  Volume removal is refused if any container still references it.

#### Lifecycle commands (Windows and Linux)

Prerequisites: Docker Engine/Desktop (`docker compose`) or Podman Desktop/CLI.
The npm commands run identically in PowerShell on Windows and bash/zsh on Linux.
The manager uses `docker compose` or `podman compose` with `compose.test.yml`
when a Compose provider is available, and otherwise falls back to direct
`docker`/`podman` commands with the exact same Compose settings (so a Podman
installation without `podman-compose` or `docker-compose` still works).

| Goal | npm command (Windows & Linux) | Compose equivalent |
| --- | --- | --- |
| Start test DB and wait until ready | `npm run test:db:up` | `docker compose -f compose.test.yml -p payjar-test up -d --wait` |
| Check DB readiness only (non-destructive) | `npm run test:db:ready` | `pg_isready -h 127.0.0.1 -p 55432 -U postgres -d payjar_test` |
| Check container health, port binding, and DB | `npm run test:db:status` | `docker compose -f compose.test.yml -p payjar-test ps` |
| Run PostgreSQL integration tests | `npm run test:integration` | Requires ready DB; runs `test:db:ready` gate first |
| Run portable + integration suites | `npm run test:all` | Requires ready DB |
| Reset test data (recreate `public` schema) | `npm run test:db:reset` | Data/schema reset inside `payjar_test` only |
| Full fresh container + volume recreate | `npm run test:db:recreate` | `down -v` followed by `up -d` |
| Stop test DB (keep container and volume) | `npm run test:db:stop` | `docker compose -f compose.test.yml -p payjar-test stop` |
| Remove disposable test container and volume | `npm run test:db:down` | `docker compose -f compose.test.yml -p payjar-test down -v` |

Typical local flow on either platform:

```bash
npm ci
npm run test:db:up
npm run test:db:status
npm run test:integration
npm run test:all
npm run test:db:down
```

`npm run test:integration` runs `npm run test:db:ready` first, so integration
suites never start before PostgreSQL accepts connections on `payjar_test`. It
then runs `tests/integration` sequentially (`--runInBand`) because suites share
`payjar_test` and reset or truncate tables. `npm test` needs no database and can
be run while the test container is stopped or removed.

PowerShell callers can still run `./scripts/postgres-test-db.ps1 <action>` with
`up`, `recreate`, `ready`, `status`, `reset`, `stop`, or `down`; it is a thin
wrapper around `scripts/postgres-test-db.mjs` and never removes `payjar-postgres`.

#### Port conflicts and custom test URLs

- If `55432` is already in use (for example, by a legacy `payjar-postgres`
  container that publishes `0.0.0.0:55432`), either run the disposable test DB on
  another loopback port or stop the legacy container (stopping does not delete
  its data). Our scripts never stop or delete `payjar-postgres`.
  With an alternate port:

  ```bash
  # Linux / macOS
  export PAYJAR_TEST_DB_PORT=55433
  export TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55433/payjar_test
  npm run test:db:up
  npm run test:integration
  ```

  ```powershell
  # Windows PowerShell
  $env:PAYJAR_TEST_DB_PORT = '55433'
  $env:TEST_DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:55433/payjar_test'
  npm run test:db:up
  npm run test:integration
  ```

- Prefer `127.0.0.1` over `localhost` on Windows with Podman: `localhost` can
  resolve to IPv6 `::1` while the container port is published on IPv4 loopback.
- You can also point `TEST_DATABASE_URL` at any local PostgreSQL server's
  `payjar_test` database (for example a CI `services:` container). The
  readiness gate and test suites do not require the container to have been
  started by our script.

#### Linux CI

`.github/workflows/integration-tests.yml` runs on GitHub-hosted `ubuntu-latest`:
it starts `compose.test.yml` with `docker compose`, verifies readiness and
loopback binding, runs typechecks, portable coverage, and `npm run test:all`,
and always removes the disposable test container and volume afterwards.

#### What the PostgreSQL suites verify

- **Migration lifecycle (`tests/integration/migrations.postgres.test.ts`):**
  fresh database applies all migrations including `.postgres.sql` add-ons;
  reruns skip applied migrations without altering `applied_at`; a failing
  migration rolls back earlier DDL/DML statements in the same transaction and
  allows retry once fixed; failure inside a `.postgres.sql` add-on rolls back its
  portable file too; modified portable SQL or `.postgres.sql` sidecars fail
  checksum validation; concurrent runs are serialized by PostgreSQL advisory
  locks so migrations execute once; PostgreSQL-specific constraints (`EXCLUDE`,
  partial unique indexes, append-only triggers) are enforced. Failure and
  checksum tests use disposable fixtures in OS temporary directories and
  isolated database schemas — repository migration files are never modified.
- **Persistence and constraints (`tests/integration/budgeting.postgres.test.ts`):**
  budget creation and service/DB ownership, unique active budget, non-overlapping
  periods, income and expense persistence, idempotent income and expense writes,
  optimistic locking on jar allocations and concurrent period closes,
  transaction rollbacks on mid-transaction failures, period close/reopen/re-close
  history, rollover persistence including partial unique rollover indexes,
  append-only audit enforcement on `UPDATE`/`DELETE`/`TRUNCATE`, and refusal of
  destructive helpers against non-`payjar_test` databases.


## API endpoints

- `GET /health`
- `POST /wallets`
- `GET /wallets/:userId`
- `GET /wallets/:userId/ledger`
- `POST /wallets/:userId/deposits` (requires `idempotency-key` header)
- `POST /transfers` (requires `idempotency-key` header)
- `GET /transactions?userId=...`
- `GET /transactions/:reference`
- `POST /webhooks/paystack`
- `GET /docs`
- `GET /openapi.json`

## Data model

The initial migration in `database/migrations/001_initial_schema.sql` includes
the legacy wallet module: `wallets`, `transactions`, `ledger_entries`, and
`idempotency_keys`. Those tables are unchanged and remain isolated from budgeting
records.

The budgeting tables listed under **Database schema and migrations** model users, budgets,
periods, jars, allocations, income, expenses, commitments, close-time
summaries, rollovers, and audit history. See
`docs/DATABASE-DOMAIN-MODEL.md` for the entity relationships and constraints.

Indexes cover transaction lookups, ledger history, user/status lookups, recent
period and expense queries, and jar/period summary queries.
