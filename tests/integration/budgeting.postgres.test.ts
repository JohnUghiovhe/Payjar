import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from '@jest/globals';
import { Pool } from 'pg';

import type { Kobo } from '../../src/budgeting/money.js';
import { AppError } from '../../src/errors.js';
import {
  createCategory,
  createJar,
  createUser,
  getActiveBudgetPeriod,
  getBudget,
  getBudgetPeriod,
  getJarAllocation,
  getUserActiveBudget,
  listAuditEventsForEntity,
  listBudgetPeriods,
  listExpenses,
  listIncomeEntries,
  listJarAllocations,
  listPeriodJarSummaries,
  listRolloverRecords,
} from '../../src/repositories/budgeting/index.js';
import { BudgetingService } from '../../src/services/budgeting.service.js';

import {
  assertTestDatabaseReady,
  clearData,
  createTestPool,
  expectDatabaseError,
  resetSchema,
  TEST_DATABASE_URL,
} from './support/postgres.js';
import { validateTestDatabaseUrl } from './support/test-database-url.js';

const USER_1 = '00000000-0000-0000-0000-000000000001';
const USER_2 = '00000000-0000-0000-0000-000000000002';
const CATEGORY_1 = '30000000-0000-0000-0000-000000000001';
const JAR_STANDARD = '40000000-0000-0000-0000-000000000001';
const JAR_SAVINGS = '40000000-0000-0000-0000-000000000002';

const LARGE_KOBO = 9_007_199_254_740_993n; // 2^53 + 1, unsafe as a JS number.

let pool: Pool;
let service: BudgetingService;
let idempotencyCounter = 0;

const nextIdempotencyKey = (prefix: string): string =>
  `integration-${prefix}-${++idempotencyCounter}`;

const sum = (amounts: readonly Kobo[]): Kobo =>
  amounts.reduce((total, amount) => total + amount, 0n);

const createBudgetCommand = (
  openingUnallocatedKobo: Kobo = 100_000n,
  key = nextIdempotencyKey('budget'),
) => ({
  userId: USER_1,
  idempotencyKey: key,
  name: 'Monthly',
  periodType: 'monthly' as const,
  timezone: 'Africa/Lagos',
  initialPeriod: {
    startsOn: '2026-11-01',
    endsOn: '2026-11-30',
    name: 'November',
    openingUnallocatedKobo,
  },
});

const createBudgetWithPeriod = async (openingUnallocatedKobo: Kobo = 100_000n) => {
  const command = createBudgetCommand(openingUnallocatedKobo);
  const budget = await service.createBudget(command);
  const period = await getActiveBudgetPeriod(pool, budget.id);

  if (!period) {
    throw new Error('Expected an active budget period to be created.');
  }

  return { budget, period, command };
};

const seedJars = async (budgetId: string) => {
  await createCategory(pool, { id: CATEGORY_1, userId: USER_1, name: 'Food' });
  await createJar(pool, {
    id: JAR_STANDARD,
    budgetId,
    userId: USER_1,
    name: 'Food',
    kind: 'standard',
    rolloverPolicy: 'release_to_general_pool',
  });
  await createJar(pool, {
    id: JAR_SAVINGS,
    budgetId,
    userId: USER_1,
    name: 'Emergency',
    kind: 'savings',
    rolloverPolicy: 'carry_forward',
  });
};

beforeAll(async () => {
  pool = createTestPool();
  await assertTestDatabaseReady(pool);
  await resetSchema(pool);
});

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  await clearData(pool);
  await createUser(pool, {
    id: USER_1,
    authSubject: 'auth-1',
    displayName: 'User One',
  });
  await createUser(pool, {
    id: USER_2,
    authSubject: 'auth-2',
    displayName: 'User Two',
  });
  service = new BudgetingService(
    pool,
    () => new Date('2026-11-10T12:00:00.000Z'),
  );
});

describe('budgeting persistence and integration (PostgreSQL)', () => {
  test('persists budgets and enforces active-budget, active-period, and overlap constraints', async () => {
    const { budget, period, command } = await createBudgetWithPeriod();

    await expect(getBudget(pool, budget.id)).resolves.toMatchObject({
      id: budget.id,
      userId: USER_1,
      name: 'Monthly',
      status: 'active',
      version: 1,
    });
    await expect(getUserActiveBudget(pool, USER_1)).resolves.toMatchObject({
      id: budget.id,
    });
    await expect(getActiveBudgetPeriod(pool, budget.id)).resolves.toMatchObject(
      { id: period.id, sequence: 1, status: 'active' },
    );

    // Replaying the idempotent request returns the stored budget.
    await expect(service.createBudget(command)).resolves.toMatchObject({
      id: budget.id,
    });

    // A new key cannot create a second active budget.
    await expect(
      service.createBudget(createBudgetCommand()),
    ).rejects.toMatchObject({ statusCode: 409 });

    // The database, not only the service, rejects a second active budget.
    await expectDatabaseError(
      pool.query(
        `INSERT INTO budgets (id, user_id, name, period_type, timezone, status)
         VALUES ('10000000-0000-0000-0000-000000000099', $1, 'Second', 'monthly', 'Africa/Lagos', 'active')`,
        [USER_1],
      ),
      { code: '23505', constraint: 'budgets_one_active_per_user' },
    );

    // One active period per budget is also a database invariant.
    await expectDatabaseError(
      pool.query(
        `INSERT INTO budget_periods
           (id, budget_id, user_id, sequence, starts_on, ends_on, timezone, status)
         VALUES ('20000000-0000-0000-0000-000000000099', $1, $2, 2,
                 '2026-12-01', '2026-12-31', 'Africa/Lagos', 'active')`,
        [budget.id, USER_1],
      ),
      { code: '23505', constraint: 'budget_periods_one_active_per_budget' },
    );

    // PostgreSQL-only exclusion constraint rejects overlapping periods.
    await expectDatabaseError(
      pool.query(
        `INSERT INTO budget_periods
           (id, budget_id, user_id, sequence, starts_on, ends_on, timezone, status)
         VALUES ('20000000-0000-0000-0000-000000000098', $1, $2, 3,
                 '2026-11-15', '2026-12-15', 'Africa/Lagos', 'draft')`,
        [budget.id, USER_1],
      ),
      { code: '23P01', constraint: 'budget_periods_no_overlap' },
    );
  });

  test('persists exact kobo allocations and rejects a stale concurrent update', async () => {
    const { budget, period } = await createBudgetWithPeriod(LARGE_KOBO * 2n);
    await seedJars(budget.id);

    const created = await service.saveJarAllocations({
      userId: USER_1,
      budgetId: budget.id,
      periodId: period.id,
      allocations: [
        { jarId: JAR_STANDARD, amountKobo: LARGE_KOBO, expectedVersion: 0 },
      ],
    });

    expect(created.allocations[0]).toMatchObject({
      jarId: JAR_STANDARD,
      amountKobo: LARGE_KOBO,
      version: 1,
    });

    const stored = await getJarAllocation(pool, period.id, JAR_STANDARD);
    expect(stored?.amountKobo).toBe(LARGE_KOBO);

    // Confirm the value survived BIGINT storage without a float round-trip.
    const raw = await pool.query<{ amount: string }>(
      `SELECT amount_kobo::text AS amount
       FROM jar_allocations
       WHERE period_id = $1 AND jar_id = $2`,
      [period.id, JAR_STANDARD],
    );
    expect(raw.rows[0]?.amount).toBe(LARGE_KOBO.toString());

    // Both writes start from version 1; PostgreSQL row locking serialises them
    // and the optimistic check rejects exactly one stale update.
    const results = await Promise.allSettled([
      service.saveJarAllocations({
        userId: USER_1,
        budgetId: budget.id,
        periodId: period.id,
        allocations: [
          { jarId: JAR_STANDARD, amountKobo: 1_000n, expectedVersion: 1 },
        ],
      }),
      service.saveJarAllocations({
        userId: USER_1,
        budgetId: budget.id,
        periodId: period.id,
        allocations: [
          { jarId: JAR_STANDARD, amountKobo: 2_000n, expectedVersion: 1 },
        ],
      }),
    ]);

    const fulfilled = results.filter(result => result.status === 'fulfilled');
    const rejected = results.filter(result => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      statusCode: 409,
    });

    const allocations = await listJarAllocations(pool, period.id);
    expect(allocations).toHaveLength(1);
    expect(allocations[0]).toMatchObject({ version: 2 });
    expect([1_000n, 2_000n]).toContain(allocations[0]?.amountKobo);
  });

  test('persists income and expenses with exact amounts, idempotency, and refund links', async () => {
    const { budget, period } = await createBudgetWithPeriod();
    await seedJars(budget.id);

    const incomeCommand = {
      userId: USER_1,
      idempotencyKey: nextIdempotencyKey('income'),
      periodId: period.id,
      amountKobo: LARGE_KOBO,
      status: 'received' as const,
      receivedAt: '2026-11-02T09:00:00.000Z',
      note: 'Salary',
    };

    const income = await service.recordIncome(incomeCommand);
    expect(income.amountKobo).toBe(LARGE_KOBO);

    // The idempotent response is stored as JSON and must restore the bigint.
    await expect(service.recordIncome(incomeCommand)).resolves.toMatchObject({
      id: income.id,
      amountKobo: LARGE_KOBO,
    });

    await expect(
      service.recordIncome({ ...incomeCommand, amountKobo: LARGE_KOBO + 1n }),
    ).rejects.toMatchObject({ statusCode: 409 });

    await expect(listIncomeEntries(pool, period.id)).resolves.toHaveLength(1);

    const expense = await service.recordExpense({
      userId: USER_1,
      idempotencyKey: nextIdempotencyKey('expense'),
      periodId: period.id,
      categoryId: CATEGORY_1,
      jarId: JAR_STANDARD,
      amountKobo: 123_456_789_012_345n,
      occurredAt: '2026-11-03T09:00:00.000Z',
    });
    expect(expense.amountKobo).toBe(123_456_789_012_345n);

    const refund = await service.recordExpense({
      userId: USER_1,
      idempotencyKey: nextIdempotencyKey('refund'),
      periodId: period.id,
      categoryId: CATEGORY_1,
      jarId: JAR_STANDARD,
      entryType: 'refund',
      adjustsExpenseId: expense.id,
      amountKobo: 12_345n,
      occurredAt: '2026-11-04T09:00:00.000Z',
      reason: 'Merchant refunded part of the purchase',
    });
    expect(refund).toMatchObject({
      entryType: 'refund',
      adjustsExpenseId: expense.id,
      amountKobo: 12_345n,
    });

    const persisted = await listExpenses(pool, period.id);
    expect(persisted.map(item => item.id)).toEqual(
      expect.arrayContaining([expense.id, refund.id]),
    );
    expect(
      persisted.find(item => item.id === expense.id)?.amountKobo,
    ).toBe(123_456_789_012_345n);

    // Refund and expense links are enforced by the database itself.
    await expectDatabaseError(
      pool.query(
        `INSERT INTO expenses
           (id, user_id, budget_period_id, category_id, entry_type, amount_kobo, occurred_at)
         VALUES ('70000000-0000-0000-0000-000000000099', $1, $2, $3, 'refund', 10, now())`,
        [USER_1, period.id, CATEGORY_1],
      ),
      { code: '23514' },
    );
  });

  test('rolls back a period close when a database write fails mid-transaction', async () => {
    const { budget, period } = await createBudgetWithPeriod();
    await seedJars(budget.id);

    await service.saveJarAllocations({
      userId: USER_1,
      budgetId: budget.id,
      periodId: period.id,
      allocations: [
        { jarId: JAR_STANDARD, amountKobo: 30_000n, expectedVersion: 0 },
      ],
    });

    await pool.query(`
      CREATE OR REPLACE FUNCTION test_fail_rollover_insert()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $$
      BEGIN
        RAISE EXCEPTION 'injected rollover persistence failure';
      END;
      $$;
      CREATE TRIGGER test_fail_rollover_insert
        BEFORE INSERT ON rollover_records
        FOR EACH ROW
        EXECUTE FUNCTION test_fail_rollover_insert();
    `);

    try {
      await expect(
        service.closeBudgetPeriod({
          userId: USER_1,
          actorId: USER_1,
          periodId: period.id,
          expectedVersion: period.version,
          nextPeriod: {
            startsOn: '2026-12-01',
            endsOn: '2026-12-31',
            name: 'December',
          },
        }),
      ).rejects.toMatchObject({ name: 'RepositoryError' });
    } finally {
      await pool.query(
        'DROP TRIGGER IF EXISTS test_fail_rollover_insert ON rollover_records',
      );
    }

    // Nothing from the failed transaction survives.
    await expect(getBudgetPeriod(pool, period.id)).resolves.toMatchObject({
      status: 'active',
      closingUnallocatedKobo: null,
    });
    await expect(listBudgetPeriods(pool, budget.id)).resolves.toHaveLength(1);
    await expect(
      listPeriodJarSummaries(pool, period.id, { includeSuperseded: true }),
    ).resolves.toHaveLength(0);
    await expect(
      listRolloverRecords(pool, period.id, { includeSuperseded: true }),
    ).resolves.toHaveLength(0);
    const audit = await listAuditEventsForEntity(
      pool,
      'budget_period',
      period.id,
    );
    expect(audit.map(event => event.action)).toEqual(['budget_period.created']);
  });

  test('rolls back every budget write when the audit insert fails', async () => {
    await pool.query(`
      CREATE OR REPLACE FUNCTION test_fail_audit_insert()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $$
      BEGIN
        RAISE EXCEPTION 'injected audit persistence failure';
      END;
      $$;
      CREATE TRIGGER test_fail_audit_insert
        BEFORE INSERT ON audit_events
        FOR EACH ROW
        EXECUTE FUNCTION test_fail_audit_insert();
    `);

    try {
      await expect(
        service.createBudget(createBudgetCommand()),
      ).rejects.toMatchObject({ name: 'RepositoryError' });
    } finally {
      await pool.query(
        'DROP TRIGGER IF EXISTS test_fail_audit_insert ON audit_events',
      );
    }

    await expect(getUserActiveBudget(pool, USER_1)).resolves.toBeNull();
    const budgets = await pool.query('SELECT id FROM budgets WHERE user_id = $1', [
      USER_1,
    ]);
    expect(budgets.rowCount).toBe(0);
    const idempotency = await pool.query(
      'SELECT key FROM idempotency_keys WHERE scope = $1',
      [`budgeting:budget:${USER_1}`],
    );
    expect(idempotency.rowCount).toBe(0);
    const audit = await pool.query('SELECT id FROM audit_events WHERE user_id = $1', [
      USER_1,
    ]);
    expect(audit.rowCount).toBe(0);
  });

  test('closes, reopens, revises, and activates a period with persisted rollover state', async () => {
    const { budget, period } = await createBudgetWithPeriod();
    await seedJars(budget.id);

    await service.saveJarAllocations({
      userId: USER_1,
      budgetId: budget.id,
      periodId: period.id,
      allocations: [
        { jarId: JAR_STANDARD, amountKobo: 30_000n, expectedVersion: 0 },
        { jarId: JAR_SAVINGS, amountKobo: 20_000n, expectedVersion: 0 },
      ],
    });
    await service.recordIncome({
      userId: USER_1,
      idempotencyKey: nextIdempotencyKey('income'),
      periodId: period.id,
      amountKobo: 10_000n,
      status: 'received',
      receivedAt: '2026-11-02T09:00:00.000Z',
    });
    await service.recordExpense({
      userId: USER_1,
      idempotencyKey: nextIdempotencyKey('expense'),
      periodId: period.id,
      categoryId: CATEGORY_1,
      amountKobo: 5_000n,
      occurredAt: '2026-11-03T09:00:00.000Z',
    });
    await service.recordExpense({
      userId: USER_1,
      idempotencyKey: nextIdempotencyKey('expense'),
      periodId: period.id,
      categoryId: CATEGORY_1,
      jarId: JAR_STANDARD,
      amountKobo: 10_000n,
      occurredAt: '2026-11-04T09:00:00.000Z',
    });
    await service.recordExpense({
      userId: USER_1,
      idempotencyKey: nextIdempotencyKey('expense'),
      periodId: period.id,
      categoryId: CATEGORY_1,
      jarId: JAR_SAVINGS,
      amountKobo: 25_000n,
      occurredAt: '2026-11-05T09:00:00.000Z',
    });

    const closeCommand = {
      userId: USER_1,
      actorId: USER_1,
      periodId: period.id,
      expectedVersion: period.version,
      nextPeriod: {
        startsOn: '2026-12-01',
        endsOn: '2026-12-31',
        name: 'December',
      },
    };

    const closed = await service.closeBudgetPeriod(closeCommand);

    expect(closed.period).toMatchObject({
      status: 'closed',
      closingUnallocatedKobo: 55_000n,
      totalIncomeKobo: 10_000n,
      totalExpenseKobo: 40_000n,
      totalAllocatedKobo: 50_000n,
      totalReleasedKobo: 20_000n,
      totalCarriedKobo: 50_000n,
      totalShortfallKobo: 5_000n,
    });
    expect(closed.nextPeriod).toMatchObject({
      status: 'draft',
      sequence: 2,
      openingUnallocatedKobo: 75_000n,
    });

    const standardSummary = closed.summaries.find(
      summary => summary.jarId === JAR_STANDARD,
    );
    const savingsSummary = closed.summaries.find(
      summary => summary.jarId === JAR_SAVINGS,
    );
    expect(standardSummary).toMatchObject({
      closingBalanceKobo: 20_000n,
      carriedForwardKobo: 0n,
      releasedToGeneralPoolKobo: 20_000n,
    });
    expect(savingsSummary).toMatchObject({
      closingBalanceKobo: -5_000n,
      carriedForwardKobo: -5_000n,
      shortfallKobo: 5_000n,
    });
    expect(sum(closed.rollovers.map(item => item.carriedForwardKobo))).toBe(
      50_000n,
    );
    expect(
      closed.rollovers.filter(item => item.scope === 'general_pool'),
    ).toHaveLength(1);
    expect(closed.rollovers).toHaveLength(3);

    // Closing the same version twice is rejected and does not duplicate rows.
    await expect(
      service.closeBudgetPeriod(closeCommand),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      listPeriodJarSummaries(pool, period.id),
    ).resolves.toHaveLength(2);
    await expect(listRolloverRecords(pool, period.id)).resolves.toHaveLength(3);

    // Closed periods reject ordinary financial edits.
    await expect(
      service.recordExpense({
        userId: USER_1,
        idempotencyKey: nextIdempotencyKey('expense'),
        periodId: period.id,
        categoryId: CATEGORY_1,
        amountKobo: 1_000n,
        occurredAt: '2026-11-06T09:00:00.000Z',
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      service.saveJarAllocations({
        userId: USER_1,
        budgetId: budget.id,
        periodId: period.id,
        allocations: [
          { jarId: JAR_STANDARD, amountKobo: 1_000n, expectedVersion: 1 },
        ],
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    // Reopening records the reason and permits a corrective edit.
    const reopened = await service.reopenBudgetPeriod({
      userId: USER_1,
      actorId: USER_1,
      periodId: closed.period.id,
      expectedVersion: closed.period.version,
      reason: 'Correct a late expense',
    });
    expect(reopened).toMatchObject({
      status: 'active',
      closingUnallocatedKobo: null,
      reopenCount: 1,
    });

    await service.recordExpense({
      userId: USER_1,
      idempotencyKey: nextIdempotencyKey('expense'),
      periodId: reopened.id,
      categoryId: CATEGORY_1,
      amountKobo: 2_000n,
      occurredAt: '2026-11-06T09:00:00.000Z',
    });

    const revised = await service.closeBudgetPeriod({
      ...closeCommand,
      expectedVersion: reopened.version,
    });
    expect(revised.period.closingUnallocatedKobo).toBe(53_000n);
    expect(revised.nextPeriod.openingUnallocatedKobo).toBe(73_000n);
    expect(revised.summaries.every(summary => summary.revision === 2)).toBe(true);
    expect(revised.rollovers.every(rollover => rollover.revision === 2)).toBe(true);
    await expect(
      listPeriodJarSummaries(pool, period.id, { includeSuperseded: true }),
    ).resolves.toHaveLength(4);
    await expect(
      listRolloverRecords(pool, period.id, { includeSuperseded: true }),
    ).resolves.toHaveLength(6);

    const periodAudit = await listAuditEventsForEntity(
      pool,
      'budget_period',
      period.id,
    );
    expect(periodAudit.map(event => event.action)).toEqual(
      expect.arrayContaining([
        'budget_period.closed',
        'budget_period.reopened',
      ]),
    );
    expect(
      periodAudit.find(event => event.action === 'budget_period.reopened')?.reason,
    ).toBe('Correct a late expense');

    // Audit rows are append-only at the database level.
    const auditId = periodAudit[0]!.id;
    await expectDatabaseError(
      pool.query('UPDATE audit_events SET reason = $2 WHERE id = $1', [
        auditId,
        'tampered',
      ]),
      { code: 'P0001' },
    );
    await expectDatabaseError(
      pool.query('DELETE FROM audit_events WHERE id = $1', [auditId]),
      { code: 'P0001' },
    );

    // Activating the prepared period carries the savings shortfall forward.
    const activated = await service.activateBudgetPeriod({
      userId: USER_1,
      actorId: USER_1,
      periodId: revised.nextPeriod.id,
    });
    expect(activated.status).toBe('active');
    expect(activated.openingUnallocatedKobo).toBe(73_000n);

    const nextState = await service.getBudgetState({
      userId: USER_1,
      budgetId: budget.id,
      periodId: activated.id,
    });
    expect(
      nextState.jars.find(item => item.jar.id === JAR_SAVINGS)?.openingBalanceKobo,
    ).toBe(-5_000n);

    // A closed period cannot be reopened once the next period is active.
    await expect(
      service.reopenBudgetPeriod({
        userId: USER_1,
        actorId: USER_1,
        periodId: period.id,
        expectedVersion: revised.period.version,
        reason: 'Too late to reopen',
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  test('enforces ownership, amounts, snapshots, and naming constraints in PostgreSQL', async () => {
    const { budget, period } = await createBudgetWithPeriod();
    await seedJars(budget.id);

    // Cross-user ownership is rejected by composite foreign keys.
    await expectDatabaseError(
      pool.query(
        `INSERT INTO jar_allocations
           (id, user_id, budget_id, period_id, jar_id, amount_kobo)
         VALUES ('60000000-0000-0000-0000-000000000099', $1, $2, $3, $4, 1000)`,
        [USER_2, budget.id, period.id, JAR_STANDARD],
      ),
      { code: '23503' },
    );

    await expectDatabaseError(
      pool.query(
        `INSERT INTO income_entries
           (id, user_id, budget_period_id, amount_kobo, status, received_at)
         VALUES ('60000000-0000-0000-0000-000000000098', $1,
                 '20000000-0000-0000-0000-000000000098', 500, 'received', now())`,
        [USER_1],
      ),
      { code: '23503' },
    );

    // Invalid amounts and incomplete close snapshots are rejected.
    await expectDatabaseError(
      pool.query(
        `INSERT INTO jar_allocations
           (id, user_id, budget_id, period_id, jar_id, amount_kobo)
         VALUES ('60000000-0000-0000-0000-000000000097', $1, $2, $3, $4, -1)`,
        [USER_1, budget.id, period.id, JAR_STANDARD],
      ),
      { code: '23514' },
    );

    await expectDatabaseError(
      pool.query(`UPDATE budget_periods SET status = 'closed' WHERE id = $1`, [
        period.id,
      ]),
      { code: '23514' },
    );

    // Summary arithmetic must match the stored closing balance.
    await expectDatabaseError(
      pool.query(
        `INSERT INTO period_jar_summaries
           (id, user_id, budget_id, period_id, jar_id, opening_balance_kobo,
            allocated_kobo, spent_kobo, closing_balance_kobo, rollover_policy,
            carried_forward_kobo, released_to_general_pool_kobo, shortfall_kobo)
         VALUES ('90000000-0000-0000-0000-000000000099', $1, $2, $3, $4,
                 0, 1000, 0, 1000, 'release_to_general_pool', 999, 1000, 0)`,
        [USER_1, budget.id, period.id, JAR_STANDARD],
      ),
      { code: '23514' },
    );

    // Duplicate allocations are prevented by the (period_id, jar_id) key.
    await service.saveJarAllocations({
      userId: USER_1,
      budgetId: budget.id,
      periodId: period.id,
      allocations: [{ jarId: JAR_STANDARD, amountKobo: 1_000n, expectedVersion: 0 }],
    });
    await expectDatabaseError(
      pool.query(
        `INSERT INTO jar_allocations
           (id, user_id, budget_id, period_id, jar_id, amount_kobo)
         VALUES ('60000000-0000-0000-0000-000000000096', $1, $2, $3, $4, 1000)`,
        [USER_1, budget.id, period.id, JAR_STANDARD],
      ),
      { code: '23505' },
    );

    // Jar names are unique per budget, case-insensitively.
    await expectDatabaseError(
      pool.query(
        `INSERT INTO jars (id, budget_id, user_id, name, kind, rollover_policy)
         VALUES ('40000000-0000-0000-0000-000000000099', $1, $2, 'food', 'standard',
                 'release_to_general_pool')`,
        [budget.id, USER_1],
      ),
      { code: '23505', constraint: 'jars_name_unique_per_budget' },
    );
  });

  test('keeps the existing active budget when a concurrent create loses the race', async () => {
    const results = await Promise.allSettled([
      service.createBudget(createBudgetCommand()),
      service.createBudget(createBudgetCommand()),
    ]);

    const fulfilled = results.filter(result => result.status === 'fulfilled');
    const rejected = results.filter(result => result.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(AppError);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      statusCode: 409,
    });

    const budgets = await pool.query<{ id: string }>(
      'SELECT id FROM budgets WHERE user_id = $1 AND status = $2',
      [USER_1, 'active'],
    );
    expect(budgets.rowCount).toBe(1);
  });

  test('enforces append-only audit records against TRUNCATE as well as UPDATE and DELETE', async () => {
    await createBudgetWithPeriod();

    const before = await pool.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM audit_events',
    );
    expect(Number(before.rows[0]?.count)).toBeGreaterThan(0);

    await expectDatabaseError(
      pool.query('TRUNCATE audit_events'),
      { code: 'P0001' },
    );
    await expectDatabaseError(
      pool.query('TRUNCATE TABLE audit_events CASCADE'),
      { code: 'P0001' },
    );

    const after = await pool.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM audit_events',
    );
    expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
  });

  test('enforces rollover revision and current-row partial unique indexes', async () => {
    const { budget, period } = await createBudgetWithPeriod(LARGE_KOBO);
    await seedJars(budget.id);

    await service.saveJarAllocations({
      userId: USER_1,
      budgetId: budget.id,
      periodId: period.id,
      allocations: [
        { jarId: JAR_STANDARD, amountKobo: 30_000n, expectedVersion: 0 },
      ],
    });
    await service.closeBudgetPeriod({
      userId: USER_1,
      actorId: USER_1,
      periodId: period.id,
      expectedVersion: period.version,
      nextPeriod: {
        startsOn: '2026-12-01',
        endsOn: '2026-12-31',
        name: 'December',
      },
    });

    // These four partial unique indexes are dropped in pg-mem tests; verify all
    // four exist and reject duplicates in PostgreSQL while allowing superseded rows.
    const indexes = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'public' AND tablename = 'rollover_records'`,
    );
    expect(indexes.rows.map(row => row.indexname)).toEqual(
      expect.arrayContaining([
        'rollover_records_jar_revision',
        'rollover_records_general_revision',
        'rollover_records_current_jar',
        'rollover_records_current_general',
      ]),
    );

    let sequence = 100;
    const insertRolloverRow = (
      scope: 'jar' | 'general_pool',
      jarId: string | null,
      revision: number,
      supersededAt: string | null,
    ): Promise<unknown> => {
      sequence += 1;
      const id = `40000000-0000-0000-0000-${String(sequence).padStart(12, '0')}`;
      return pool.query(
        `INSERT INTO rollover_records
           (id, user_id, budget_id, period_id, jar_id, scope, revision, policy,
            closing_balance_kobo, carried_forward_kobo, released_to_general_pool_kobo,
            shortfall_kobo, superseded_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7,
                 CASE WHEN $6 = 'jar' THEN 'carry_forward' ELSE NULL END,
                 1000, 1000, 0, 0, $8, $2)`,
        [
          id,
          USER_1,
          budget.id,
          period.id,
          jarId,
          scope,
          revision,
          supersededAt,
        ],
      );
    };

    const supersededAt = '2026-11-20T12:00:00.000Z';

    // (period_id, jar_id, revision) WHERE scope = 'jar': superseded_at is non-null,
    // so only the jar revision index applies.
    await expectDatabaseError(
      insertRolloverRow('jar', JAR_STANDARD, 1, supersededAt),
      { code: '23505', constraint: 'rollover_records_jar_revision' },
    );

    // (period_id, jar_id) WHERE scope = 'jar' AND superseded_at IS NULL: distinct
    // revision avoids jar_revision so only current_jar applies.
    await expectDatabaseError(
      insertRolloverRow('jar', JAR_STANDARD, 99, null),
      { code: '23505', constraint: 'rollover_records_current_jar' },
    );

    await expectDatabaseError(
      insertRolloverRow('general_pool', null, 1, supersededAt),
      { code: '23505', constraint: 'rollover_records_general_revision' },
    );

    await expectDatabaseError(
      insertRolloverRow('general_pool', null, 99, null),
      { code: '23505', constraint: 'rollover_records_current_general' },
    );

    // A superseded revision coexists with the current revision without conflict.
    await expect(
      insertRolloverRow('jar', JAR_STANDARD, 2, supersededAt),
    ).resolves.toBeDefined();
  });

  test('enforces service-level budget and period ownership for other users', async () => {
    const { budget, period } = await createBudgetWithPeriod();
    await seedJars(budget.id);

    await expect(
      service.getBudgetState({
        userId: USER_2,
        budgetId: budget.id,
        periodId: period.id,
      }),
    ).rejects.toMatchObject({ statusCode: 404 });

    await expect(
      service.getBudgetState({ userId: USER_2 }),
    ).rejects.toMatchObject({ statusCode: 404 });

    await expect(
      service.recordExpense({
        userId: USER_2,
        idempotencyKey: nextIdempotencyKey('cross-user-expense'),
        periodId: period.id,
        categoryId: CATEGORY_1,
        amountKobo: 1_000n,
        occurredAt: '2026-11-05T10:00:00.000Z',
      }),
    ).rejects.toMatchObject({ statusCode: 404 });

    await expect(
      service.closeBudgetPeriod({
        userId: USER_2,
        actorId: USER_2,
        periodId: period.id,
        expectedVersion: period.version,
        nextPeriod: {
          startsOn: '2026-12-01',
          endsOn: '2026-12-31',
          name: 'December',
        },
      }),
    ).rejects.toMatchObject({ statusCode: 404 });

    await expect(
      service.closeBudgetPeriod({
        userId: USER_1,
        actorId: USER_2,
        periodId: period.id,
        expectedVersion: period.version,
        nextPeriod: {
          startsOn: '2026-12-01',
          endsOn: '2026-12-31',
          name: 'December',
        },
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    await expect(getBudget(pool, budget.id)).resolves.toMatchObject({
      userId: USER_1,
      status: 'active',
    });
    await expect(getBudgetPeriod(pool, period.id)).resolves.toMatchObject({
      userId: USER_1,
      status: 'active',
    });
    await expect(listExpenses(pool, period.id)).resolves.toHaveLength(0);
  });

  test('persists idempotent expense writes and rejects conflicting replays', async () => {
    const { budget, period } = await createBudgetWithPeriod();
    await seedJars(budget.id);

    const expenseCommand = {
      userId: USER_1,
      idempotencyKey: nextIdempotencyKey('expense-replay'),
      periodId: period.id,
      categoryId: CATEGORY_1,
      jarId: JAR_STANDARD,
      amountKobo: 42_000n,
      occurredAt: '2026-11-05T10:00:00.000Z',
    };

    const first = await service.recordExpense(expenseCommand);
    await expect(service.recordExpense(expenseCommand)).resolves.toMatchObject({
      id: first.id,
      amountKobo: 42_000n,
    });
    await expect(
      service.recordExpense({ ...expenseCommand, amountKobo: 42_001n }),
    ).rejects.toMatchObject({ statusCode: 409 });

    const persisted = await listExpenses(pool, period.id);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.id).toBe(first.id);
  });

  test('allows only one of two concurrent period closes for the same version', async () => {
    const { budget, period } = await createBudgetWithPeriod();
    await seedJars(budget.id);

    const closeCommand = {
      userId: USER_1,
      actorId: USER_1,
      periodId: period.id,
      expectedVersion: period.version,
      nextPeriod: {
        startsOn: '2026-12-01',
        endsOn: '2026-12-31',
        name: 'December',
      },
    };

    const results = await Promise.allSettled([
      service.closeBudgetPeriod(closeCommand),
      service.closeBudgetPeriod(closeCommand),
    ]);

    const fulfilled = results.filter(result => result.status === 'fulfilled');
    const rejected = results.filter(result => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      statusCode: 409,
    });

    await expect(listBudgetPeriods(pool, budget.id)).resolves.toHaveLength(2);
    await expect(listPeriodJarSummaries(pool, period.id)).resolves.toHaveLength(
      2,
    );
    await expect(listRolloverRecords(pool, period.id)).resolves.toHaveLength(3);
    const periodState = await getBudgetPeriod(pool, period.id);
    expect(periodState).toMatchObject({ status: 'closed' });
  });

  test('refuses destructive operations against non-payjar_test databases', async () => {
    const statements: string[] = [];
    const fakeAppPool = {
      query: async (sql: string) => {
        statements.push(sql);
        return { rows: [{ database: 'payjar' }], rowCount: 1 };
      },
    } as unknown as Pool;

    await expect(resetSchema(fakeAppPool)).rejects.toThrow(
      'Refusing destructive tests outside payjar_test.',
    );
    await expect(clearData(fakeAppPool)).rejects.toThrow(
      'Refusing destructive tests outside payjar_test.',
    );
    expect(statements).toHaveLength(2);
    expect(statements.every(sql => sql.includes('current_database()'))).toBe(
      true,
    );

    // Live PostgreSQL proof: a connection to the local `postgres` maintenance DB
    // is also rejected by both URL validation and live database-name checks.
    const otherUrl = new URL(TEST_DATABASE_URL);
    otherUrl.pathname = '/postgres';
    expect(() => validateTestDatabaseUrl(otherUrl.toString())).toThrow(
      /payjar_test/,
    );

    const otherPool = new Pool({
      connectionString: otherUrl.toString(),
      max: 1,
      connectionTimeoutMillis: 5_000,
    });
    try {
      const current = await otherPool.query<{ database: string }>(
        'SELECT current_database() AS database',
      );
      expect(current.rows[0]?.database).toBe('postgres');

      await expect(resetSchema(otherPool)).rejects.toThrow(
        'Refusing destructive tests outside payjar_test.',
      );
      await expect(clearData(otherPool)).rejects.toThrow(
        'Refusing destructive tests outside payjar_test.',
      );

      const untouched = await otherPool.query<{ name: string | null }>(
        "SELECT to_regclass('public.budgets') AS name",
      );
      expect(untouched.rows[0]?.name).toBeNull();
    } finally {
      await otherPool.end();
    }
  });
});
