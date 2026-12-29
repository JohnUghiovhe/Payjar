import { randomUUID } from 'crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from '@jest/globals';
import { Pool } from 'pg';

import { initializeDatabase } from '../../src/database.js';
import type { MigrationResult } from '../../src/migrations.js';

import {
  assertTestDatabaseReady,
  createTestPool,
  resetSchema,
  TEST_DATABASE_URL,
} from './support/postgres.js';

const REAL_MIGRATIONS_DIR = path.join(
  process.cwd(),
  'database',
  'migrations',
);

// Matches ADVISORY_LOCK_KEY in src/migrations.ts.
const ADVISORY_LOCK_KEY = [724169, 1] as const;

let adminPool: Pool;
const temporaryDirs: string[] = [];
const temporarySchemas = new Set<string>();

const newSchemaName = (): string => {
  const name = `migtest_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  if (!/^migtest_[a-f0-9]{16}$/.test(name)) {
    throw new Error(`Unexpected schema identifier: ${name}`);
  }
  return name;
};

const createSchemaPool = (schema: string): Pool => {
  temporarySchemas.add(schema);
  return new Pool({
    connectionString: TEST_DATABASE_URL,
    max: 5,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 5_000,
    options: `-c search_path=${schema},public`,
  });
};

const openIsolatedPool = async () => {
  const schema = newSchemaName();
  await adminPool.query(`CREATE SCHEMA "${schema}"`);
  return { schema, pool: createSchemaPool(schema) };
};

const createFixtureDir = async (
  files: Record<string, string>,
): Promise<string> => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'payjar-pg-mig-'));
  temporaryDirs.push(directory);

  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(directory, name), content, 'utf8');
  }

  return directory;
};

const copyRealMigrations = async (): Promise<string> => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), 'payjar-pg-mig-real-'),
  );
  temporaryDirs.push(directory);

  for (const entry of await readdir(REAL_MIGRATIONS_DIR)) {
    if (entry.endsWith('.sql')) {
      await cp(
        path.join(REAL_MIGRATIONS_DIR, entry),
        path.join(directory, entry),
      );
    }
  }

  return directory;
};

const getRepoMigrationIds = async (): Promise<string[]> => {
  return (await readdir(REAL_MIGRATIONS_DIR))
    .filter(
      name => name.endsWith('.sql') && !name.endsWith('.postgres.sql'),
    )
    .map(name => name.slice(0, -'.sql'.length))
    .sort();
};

const runMigrationsInDir = (pool: Pool, migrationsDir: string) =>
  initializeDatabase(pool, { migrationsDir, postgresFeatures: true });

beforeAll(async () => {
  adminPool = createTestPool(4);
  await assertTestDatabaseReady(adminPool);
  // Keep btree_gist in `public` so dropping temporary schemas never drops an
  // extension that other schemas rely on.
  await adminPool.query('CREATE EXTENSION IF NOT EXISTS btree_gist SCHEMA public');
});

afterEach(async () => {
  for (const schema of temporarySchemas) {
    if (/^migtest_[a-f0-9]{16}$/.test(schema)) {
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  }
  temporarySchemas.clear();

  for (const directory of temporaryDirs.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await adminPool.end();
});

describe('migration lifecycle (PostgreSQL)', () => {
  test('applies all migrations and PostgreSQL add-ons to a fresh database and skips them on rerun', async () => {
    const expectedIds = await getRepoMigrationIds();

    await resetSchema(adminPool);

    const tables = await adminPool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    expect(tables.rows.map(row => row.table_name)).toEqual(
      expect.arrayContaining([
        'schema_migrations',
        'wallets',
        'users',
        'budgets',
        'budget_periods',
        'jars',
        'income_entries',
        'expenses',
        'rollover_records',
        'audit_events',
      ]),
    );

    const tracking = await adminPool.query<{
      id: string;
      checksum: string;
      applied_at: string;
    }>(
      'SELECT id, checksum, applied_at::text AS applied_at FROM schema_migrations ORDER BY id',
    );
    expect(tracking.rows.map(row => row.id)).toEqual(expectedIds);
    for (const row of tracking.rows) {
      expect(row.checksum).toMatch(/^[a-f0-9]{64}$/);
      expect(row.applied_at).toBeTruthy();
    }

    // PostgreSQL-only add-ons: btree_gist, exclusion constraint, partial unique indexes, audit triggers.
    await expect(
      adminPool.query("SELECT 1 FROM pg_extension WHERE extname = 'btree_gist'"),
    ).resolves.toMatchObject({ rowCount: 1 });

    const overlap = await adminPool.query<{ contype: string }>(
      `SELECT contype FROM pg_constraint
       WHERE conname = 'budget_periods_no_overlap'
         AND conrelid = 'public.budget_periods'::regclass`,
    );
    expect(overlap.rows).toEqual([{ contype: 'x' }]);

    const partialIndexes = await adminPool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'public' AND indexname IN (
         'budgets_one_active_per_user',
         'budget_periods_one_active_per_budget',
         'jars_name_unique_per_budget'
       )`,
    );
    expect(partialIndexes.rows).toHaveLength(3);

    const triggers = await adminPool.query<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger
       WHERE NOT tgisinternal AND tgname IN (
         'audit_events_prevent_row_mutation',
         'audit_events_prevent_truncate'
       )`,
    );
    expect(triggers.rows).toHaveLength(2);

    const rerun = await initializeDatabase(adminPool);
    expect(rerun.applied).toEqual([]);
    expect(rerun.skipped).toEqual(expectedIds);

    const trackingAfter = await adminPool.query<{
      id: string;
      checksum: string;
      applied_at: string;
    }>(
      'SELECT id, checksum, applied_at::text AS applied_at FROM schema_migrations ORDER BY id',
    );
    expect(trackingAfter.rows).toEqual(tracking.rows);

    const heldLocks = await adminPool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM pg_locks
       WHERE locktype = 'advisory' AND granted = true
         AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    );
    expect(heldLocks.rows[0]?.count).toBe(0);
  });

  test('rolls back every statement of a failed migration and allows retry with a fixed fixture', async () => {
    const directory = await createFixtureDir({
      '001_fixture_base.sql':
        'CREATE TABLE fixture_base (id integer PRIMARY KEY);\nINSERT INTO fixture_base (id) VALUES (7);\n',
      '002_fixture_fail.sql':
        'CREATE TABLE fixture_partial_ddl (id integer PRIMARY KEY);\nINSERT INTO fixture_partial_ddl (id) VALUES (99);\nINSERT INTO fixture_missing_table (id) VALUES (1);\n',
    });

    const { pool } = await openIsolatedPool();
    try {
      const failure = runMigrationsInDir(pool, directory);
      await expect(failure).rejects.toMatchObject({
        name: 'MigrationError',
        migrationId: '002_fixture_fail',
      });
      await expect(failure).rejects.toThrow(/failed and was rolled back/);

      const tracking = await pool.query<{ id: string }>(
        'SELECT id FROM schema_migrations ORDER BY id',
      );
      expect(tracking.rows.map(row => row.id)).toEqual(['001_fixture_base']);

      // Real PostgreSQL undoes DDL and DML issued before the failing statement.
      const rolledBack = await pool.query<{
        partial_ddl: string | null;
      }>("SELECT to_regclass('fixture_partial_ddl') AS partial_ddl");
      expect(rolledBack.rows[0]?.partial_ddl).toBeNull();

      const baseRows = await pool.query<{ id: number }>(
        'SELECT id FROM fixture_base',
      );
      expect(baseRows.rows).toEqual([{ id: 7 }]);

      // Fix only the disposable temp fixture and retry.
      await writeFile(
        path.join(directory, '002_fixture_fail.sql'),
        'CREATE TABLE fixture_fixed (id integer PRIMARY KEY);\nINSERT INTO fixture_fixed (id) VALUES (42);\n',
        'utf8',
      );

      const retry = await runMigrationsInDir(pool, directory);
      expect(retry.applied).toEqual(['002_fixture_fail']);
      expect(retry.skipped).toEqual(['001_fixture_base']);

      const fixed = await pool.query<{ id: number }>(
        'SELECT id FROM fixture_fixed',
      );
      expect(fixed.rows).toEqual([{ id: 42 }]);
    } finally {
      await pool.end();
    }
  });

  test('rolls back portable SQL when its PostgreSQL add-on fails in the same transaction', async () => {
    const directory = await createFixtureDir({
      '001_addon_base.sql':
        'CREATE TABLE addon_base (id integer PRIMARY KEY);\n',
      '002_with_addon.sql':
        'CREATE TABLE portable_part (id integer PRIMARY KEY);\n',
      '002_with_addon.postgres.sql':
        'CREATE TABLE addon_part_failed (id integer PRIMARY KEY);\nINSERT INTO missing_addon_table (id) VALUES (1);\n',
    });

    const { pool } = await openIsolatedPool();
    try {
      await expect(
        runMigrationsInDir(pool, directory),
      ).rejects.toMatchObject({
        name: 'MigrationError',
        migrationId: '002_with_addon',
      });

      const relations = await pool.query<{
        base: string | null;
        portable: string | null;
        addon: string | null;
      }>(
        `SELECT to_regclass('addon_base') AS base,
                to_regclass('portable_part') AS portable,
                to_regclass('addon_part_failed') AS addon`,
      );
      expect(relations.rows[0]).toEqual({
        base: 'addon_base',
        portable: null,
        addon: null,
      });

      const tracking = await pool.query<{ id: string }>(
        'SELECT id FROM schema_migrations ORDER BY id',
      );
      expect(tracking.rows.map(row => row.id)).toEqual(['001_addon_base']);
    } finally {
      await pool.end();
    }
  });

  test('rejects checksum changes to applied portable SQL and PostgreSQL add-on copies', async () => {
    const expectedIds = await getRepoMigrationIds();
    const directory = await copyRealMigrations();
    const { pool } = await openIsolatedPool();

    try {
      const first = await initializeDatabase(pool, {
        migrationsDir: directory,
        postgresFeatures: true,
      });
      expect(first.applied).toEqual(expectedIds);
      expect(first.skipped).toEqual([]);

      // 1. Modify only the portable SQL of an applied migration in the temp copy.
      const portableFile = path.join(
        directory,
        '002_audit_event_append_only.sql',
      );
      const originalPortable = await readFile(
        path.join(REAL_MIGRATIONS_DIR, '002_audit_event_append_only.sql'),
        'utf8',
      );
      await writeFile(
        portableFile,
        `${originalPortable}\n-- disposable modification\n`,
        'utf8',
      );

      await expect(
        initializeDatabase(pool, {
          migrationsDir: directory,
          postgresFeatures: true,
        }),
      ).rejects.toMatchObject({
        name: 'MigrationError',
        migrationId: '002_audit_event_append_only',
      });

      await cp(
        path.join(REAL_MIGRATIONS_DIR, '002_audit_event_append_only.sql'),
        portableFile,
      );
      await expect(
        initializeDatabase(pool, {
          migrationsDir: directory,
          postgresFeatures: true,
        }),
      ).resolves.toEqual({ applied: [], skipped: expectedIds });

      // 2. Modify only the .postgres.sql add-on in the temp copy; its hash is tracked too.
      const addonName = '001_initial_schema.postgres.sql';
      const addonCopy = path.join(directory, addonName);
      const originalAddon = await readFile(
        path.join(REAL_MIGRATIONS_DIR, addonName),
        'utf8',
      );
      await writeFile(
        addonCopy,
        `${originalAddon}\n-- disposable add-on modification\n`,
        'utf8',
      );

      const addonFailure = initializeDatabase(pool, {
        migrationsDir: directory,
        postgresFeatures: true,
      });
      await expect(addonFailure).rejects.toMatchObject({
        name: 'MigrationError',
        migrationId: '001_initial_schema',
      });
      await expect(addonFailure).rejects.toThrow(
        /has changed since it was applied/,
      );

      await writeFile(addonCopy, originalAddon, 'utf8');
      await expect(
        initializeDatabase(pool, {
          migrationsDir: directory,
          postgresFeatures: true,
        }),
      ).resolves.toEqual({ applied: [], skipped: expectedIds });
    } finally {
      await pool.end();
    }
  });

  test('serializes concurrent migration attempts with an advisory lock so migrations run once', async () => {
    const ids = ['001_slow_a', '002_slow_b'];
    const directory = await createFixtureDir({
      '001_slow_a.sql':
        'CREATE TABLE race_one (id integer PRIMARY KEY);\nINSERT INTO race_one (id) VALUES (1);\nSELECT pg_sleep(0.3);\n',
      '002_slow_b.sql':
        'CREATE TABLE race_two (id integer PRIMARY KEY);\nINSERT INTO race_two (id) VALUES (2);\n',
    });

    const schema = newSchemaName();
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    temporarySchemas.add(schema);

    const poolA = createSchemaPool(schema);
    const poolB = createSchemaPool(schema);
    try {
      const [resultA, resultB] = await Promise.all([
        initializeDatabase(poolA, {
          migrationsDir: directory,
          postgresFeatures: true,
        }),
        initializeDatabase(poolB, {
          migrationsDir: directory,
          postgresFeatures: true,
        }),
      ]);

      const results = [resultA, resultB];
      const appliedResults = results.filter(result => result.applied.length > 0);
      const skippedResults = results.filter(
        result => result.applied.length === 0,
      );

      expect(appliedResults).toHaveLength(1);
      expect(skippedResults).toHaveLength(1);
      expect(appliedResults[0]?.applied).toEqual(ids);
      expect(skippedResults[0]?.applied).toEqual([]);
      expect(skippedResults[0]?.skipped).toEqual(ids);

      const tracking = await adminPool.query<{ id: string }>(
        `SELECT id FROM "${schema}".schema_migrations ORDER BY id`,
      );
      expect(tracking.rows.map(row => row.id)).toEqual(ids);

      const rowsOne = await adminPool.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM "${schema}".race_one`,
      );
      const rowsTwo = await adminPool.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM "${schema}".race_two`,
      );
      expect(rowsOne.rows[0]?.count).toBe(1);
      expect(rowsTwo.rows[0]?.count).toBe(1);
    } finally {
      await Promise.all([poolA.end(), poolB.end()]);
    }
  });

  test('blocks a concurrent runner behind a held advisory lock until release', async () => {
    const directory = await createFixtureDir({
      '001_lock_probe.sql':
        'CREATE TABLE lock_probe (id integer PRIMARY KEY);\n',
    });

    const { schema, pool } = await openIsolatedPool();
    const blockerClient = await pool.connect();
    let lockHeld = false;
    let runnerPromise: Promise<MigrationResult> | null = null;

    try {
      await blockerClient.query('SELECT pg_advisory_lock($1, $2)', [
        ...ADVISORY_LOCK_KEY,
      ]);
      lockHeld = true;

      runnerPromise = initializeDatabase(pool, {
        migrationsDir: directory,
        postgresFeatures: true,
      });
      // Prevent unhandled rejection if an assertion below fails before awaiting.
      runnerPromise.catch(() => {});

      let observedBlockedRunner = false;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const waiting = await adminPool.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM pg_locks
           WHERE locktype = 'advisory'
             AND classid = $1::oid AND objid = $2::oid
             AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
             AND NOT granted`,
          [...ADVISORY_LOCK_KEY],
        );
        if ((waiting.rows[0]?.count ?? 0) >= 1) {
          observedBlockedRunner = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }

      expect(observedBlockedRunner).toBe(true);

      const earlyTable = await adminPool.query<{ name: string | null }>(
        'SELECT to_regclass($1) AS name',
        [`"${schema}".lock_probe`],
      );
      expect(earlyTable.rows[0]?.name).toBeNull();

      await blockerClient.query('SELECT pg_advisory_unlock($1, $2)', [
        ...ADVISORY_LOCK_KEY,
      ]);
      lockHeld = false;

      const result = await runnerPromise;
      expect(result.applied).toEqual(['001_lock_probe']);
      expect(result.skipped).toEqual([]);
    } finally {
      if (lockHeld) {
        await blockerClient
          .query('SELECT pg_advisory_unlock_all()')
          .catch(() => {});
      }
      blockerClient.release();
      await pool.end();
      if (runnerPromise) {
        await runnerPromise.catch(() => {});
      }
    }
  });

  test('enforces PostgreSQL-specific constraints created by migrations on isolated schemas', async () => {
    const { schema, pool } = await openIsolatedPool();
    try {
      await initializeDatabase(pool);

      const constraint = await adminPool.query<{ contype: string }>(
        'SELECT contype FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass',
        ['budget_periods_no_overlap', `"${schema}".budget_periods`],
      );
      expect(constraint.rows).toEqual([{ contype: 'x' }]);

      // Insert two users so we can verify partial unique index vs exclusion constraint directly.
      await pool.query(
        `INSERT INTO users (id, auth_subject, display_name) VALUES
           ('00000000-0000-0000-0000-00000000aa01', 'mig-1', 'M One'),
           ('00000000-0000-0000-0000-00000000aa02', 'mig-2', 'M Two')`,
      );
      await pool.query(
        `INSERT INTO budgets (id, user_id, name, period_type, timezone, status) VALUES
           ('10000000-0000-0000-0000-00000000bb01', '00000000-0000-0000-0000-00000000aa01', 'Main', 'monthly', 'UTC', 'active')`,
      );
      await pool.query(
        `INSERT INTO budget_periods
           (id, budget_id, user_id, sequence, starts_on, ends_on, timezone, status)
         VALUES
           ('20000000-0000-0000-0000-00000000cc01', '10000000-0000-0000-0000-00000000bb01', '00000000-0000-0000-0000-00000000aa01', 1,
            '2026-11-01', '2026-11-30', 'UTC', 'active')`,
      );

      // Overlapping period rejected by GiST exclusion constraint (23P01).
      await expect(
        pool.query(
          `INSERT INTO budget_periods
             (id, budget_id, user_id, sequence, starts_on, ends_on, timezone, status)
           VALUES ('20000000-0000-0000-0000-00000000cc02', '10000000-0000-0000-0000-00000000bb01', '00000000-0000-0000-0000-00000000aa01', 2,
                   '2026-11-15', '2026-12-15', 'UTC', 'draft')`,
        ),
      ).rejects.toMatchObject({
        code: '23P01',
        constraint: 'budget_periods_no_overlap',
      });

      // Second active budget for same user rejected by partial unique index (23505).
      await expect(
        pool.query(
          `INSERT INTO budgets (id, user_id, name, period_type, timezone, status)
           VALUES ('10000000-0000-0000-0000-00000000bb02', '00000000-0000-0000-0000-00000000aa01', 'Other', 'monthly', 'UTC', 'active')`,
        ),
      ).rejects.toMatchObject({
        code: '23505',
        constraint: 'budgets_one_active_per_user',
      });
    } finally {
      await pool.end();
    }
  });
});
