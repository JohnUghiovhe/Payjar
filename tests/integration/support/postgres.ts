import { Pool } from 'pg';

import { initializeDatabase } from '../../../src/database.js';
import { validateTestDatabaseUrl } from './test-database-url.js';

/**
 * A real PostgreSQL database is required for the persistence and integration
 * suite. The default matches `scripts/postgres-test-db.ps1`; override it with
 * TEST_DATABASE_URL when using another server.
 */
export const TEST_DATABASE_URL =
  validateTestDatabaseUrl(
    process.env.TEST_DATABASE_URL ??
      'postgresql://postgres:postgres@127.0.0.1:55432/payjar_test',
  );

export const createTestPool = (): Pool =>
  new Pool({ connectionString: TEST_DATABASE_URL, max: 10 });

/**
 * Rebuilds the public schema so PostgreSQL-only migrations (exclusion
 * constraints, partial unique indexes, append-only triggers) are applied from
 * scratch. This database is dedicated to tests.
 */
const assertDedicatedTestDatabase = async (pool: Pool): Promise<void> => {
  const result = await pool.query<{ database: string }>(
    'SELECT current_database() AS database',
  );
  if (result.rows[0]?.database !== 'payjar_test') {
    throw new Error('Refusing destructive tests outside payjar_test.');
  }
};

export const resetSchema = async (pool: Pool): Promise<void> => {
  await assertDedicatedTestDatabase(pool);
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
  await pool.query('CREATE SCHEMA public');
  await initializeDatabase(pool);
};

const TRUNCATE_TABLES = `
  audit_events,
  rollover_records,
  period_jar_summaries,
  commitments,
  expenses,
  income_entries,
  income_sources,
  jar_allocations,
  jars,
  categories,
  budget_periods,
  budgets,
  users,
  ledger_entries,
  transactions,
  wallets,
  idempotency_keys
`;

export const clearData = async (pool: Pool): Promise<void> => {
  await assertDedicatedTestDatabase(pool);
  await pool.query(
    'ALTER TABLE audit_events DISABLE TRIGGER audit_events_prevent_truncate',
  );

  try {
    await pool.query(`TRUNCATE TABLE ${TRUNCATE_TABLES} CASCADE`);
  } finally {
    await pool.query(
      'ALTER TABLE audit_events ENABLE TRIGGER audit_events_prevent_truncate',
    );
  }
};

interface PgError {
  code?: string;
  constraint?: string;
  message?: string;
}

/**
 * Asserts that a query failed with a specific PostgreSQL error. Unlike pg-mem,
 * real PostgreSQL reports stable SQLSTATE codes and constraint names.
 */
export const expectDatabaseError = async (
  promise: Promise<unknown>,
  expected: { code: string; constraint?: string },
): Promise<void> => {
  let caught: unknown;

  try {
    await promise;
  } catch (error) {
    caught = error;
  }

  if (!caught) {
    throw new Error(
      `Expected the query to fail with ${expected.code}, but it succeeded.`,
    );
  }

  const error = caught as PgError;

  if (error.code !== expected.code) {
    throw new Error(
      `Expected PostgreSQL error ${expected.code}, received ${error.code ?? 'none'}: ${error.message ?? String(caught)}`,
    );
  }

  if (expected.constraint && error.constraint !== expected.constraint) {
    throw new Error(
      `Expected constraint ${expected.constraint}, received ${error.constraint ?? 'none'}: ${error.message ?? ''}`,
    );
  }
};
