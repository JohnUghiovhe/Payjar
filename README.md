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

The persistence suite runs the same service flows against a real PostgreSQL
database, so it covers the PostgreSQL-only constraints, real transactions and
rollbacks, row locking, and append-only audit triggers that pg-mem cannot
emulate.

Start the Podman (or Docker) test database:

```powershell
./scripts/postgres-test-db.ps1 up
```

Then run the integration suite:

```bash
npm run test:integration
```

Run everything:

```bash
npm run test:all
```

The script creates a `payjar-postgres` container on `127.0.0.1:55432` with the
`payjar` application database and the `payjar_test` test database. Override the
test connection with `TEST_DATABASE_URL` if you use another local server:

```bash
TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55432/payjar_test npm run test:integration
```

The integration suite drops and recreates the `public` schema. It only accepts local PostgreSQL URLs for a dedicated database named `payjar_test` without connection query overrides. Never point it at a database containing data you want to keep.

Use `127.0.0.1` rather than `localhost` with Podman on Windows: `localhost` can
resolve to IPv6 `::1`, while Podman publishes the port on IPv4.

Stop the test database when you are finished:

```powershell
./scripts/postgres-test-db.ps1 down
```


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
