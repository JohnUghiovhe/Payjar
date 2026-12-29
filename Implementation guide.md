# PAYJAR — Database & Persistence Implementation Guide

**Phase:** Database Foundation & Persistence  
**Project:** PAYJAR  
**Repository:** https://github.com/JohnUghiovhe/Payjar  
**Target integration branch:** `dev`  
**Status:** Proposed implementation guide  
**Prerequisite:** Initial Budget Calculation Engine

---

## 1. Phase Objective

Build the database foundation that allows PAYJAR to store, retrieve, update, and track users' budgets and their related financial records.

The calculation engine currently performs calculations using TypeScript functions. This phase connects those calculations to persistent data without putting database operations inside the calculation functions.

By the end of this phase, PAYJAR should be able to:

- Store a user's budget and its configuration.
- Store budget periods and their dates.
- Store jars and their allocation rules.
- Record income, expenses, and commitments.
- Save and retrieve allocation information.
- Apply rollover rules when a budget period ends.
- Preserve an audit trail for important changes.
- Maintain accurate financial records without floating-point errors.

## 2. Implementation Rules

These rules apply to every ticket in this phase.

1. **Keep the modular monolith.** Do not introduce microservices.
2. **Keep calculations separate from persistence.** Database repositories should not contain budgeting formulas.
3. **Use exact money values.** Store financial amounts in integer kobo (`BIGINT`) where practical. Do not use JavaScript floating-point arithmetic for money.
4. **Use database transactions.** Operations that change multiple related financial records must succeed or fail as one unit.
5. **Preserve history.** Do not silently overwrite or delete important financial records.
6. **Validate at the boundaries.** Validate incoming data before it reaches the database.
7. **Test both success and failure cases.** Include duplicate records, invalid references, insufficient funds, and transaction failures.
8. **Respect the approved Calculation Engine Specification v0.1.** Do not introduce new budgeting behaviour without reviewing it first.

---

# 3. Implementation Tickets

## Ticket DB-01 — Review and Finalise the Database Domain Model

**Priority:** Critical  
**Type:** Design / Technical Analysis  
**Branch:** `feature/budget-domain-model`

### Objective

Translate the approved PAYJAR budgeting rules into a clear database model before creating tables.

### Tasks

- Review the existing `database/schema.sql`.
- Identify existing user and wallet tables that the budgeting module must integrate with.
- Identify the entities required for budgeting.
- Define how each entity relates to the others.
- Decide which records need soft deletion, immutable history, or normal updates.
- Confirm how money values will be stored.
- Document all important constraints and relationships.

### Proposed entities to evaluate

| Entity | Purpose |
|---|---|
| Budgets | Stores a user's budget and configuration |
| Budget Periods | Stores each budgeting period and its date range |
| Jars | Stores the user's budget categories or money allocations |
| Jar Allocations | Records how much money is assigned to each jar |
| Income Entries | Records income received during a period |
| Expenses | Records spending against the relevant budget or jar |
| Commitments | Tracks money reserved for future obligations |
| Rollover Records | Tracks balances carried forward or released |
| Audit Logs | Records important changes to financial data |

These are proposed entities, not a final schema. Confirm whether some should be combined or split after reviewing the existing schema and domain rules.

### Acceptance Criteria

- [ ] Every proposed entity has a clear purpose.
- [ ] Entity relationships are documented.
- [ ] Primary and foreign keys are identified.
- [ ] Unique constraints and validation rules are documented.
- [ ] Money storage is defined.
- [ ] Existing wallet functionality is not duplicated unnecessarily.
- [ ] The data model supports the approved budgeting rules.
- [ ] A simple entity relationship diagram (ERD) is available.

**Deliverable:** Database domain model and ERD.

---

## Ticket DB-02 — Design and Implement Database Schema

**Priority:** Critical  
**Type:** Backend / Database  
**Branch:** `feature/budget-database-schema`

### Objective

Turn the approved domain model into a working PostgreSQL schema.

### Tasks

- Create the required tables.
- Define primary and foreign keys.
- Add unique constraints.
- Add appropriate `NOT NULL`, `CHECK`, and default constraints.
- Add indexes for common queries.
- Define timestamps such as `created_at` and `updated_at`.
- Add database-level protection against invalid financial values.
- Ensure that relationships between users, budgets, periods, jars, and transactions are valid.

### Technical guidance

- Use `BIGINT` for kobo amounts where appropriate.
- Use PostgreSQL `DATE` for calendar dates.
- Use `TIMESTAMPTZ` for event timestamps.
- Use foreign keys to protect relationships.
- Avoid storing values that can be reliably derived unless there is a clear reason to keep a snapshot.
- Keep the existing database conventions where they remain suitable.

### Acceptance Criteria

- [ ] All approved tables exist.
- [ ] Relationships and constraints work as intended.
- [ ] Invalid records are rejected by the database.
- [ ] Appropriate indexes are present.
- [ ] Existing wallet functionality remains intact.
- [ ] Schema changes can be applied in a controlled way.
- [ ] A clean database can be set up using the documented process.

**Deliverable:** Updated database schema and setup instructions.

---

## Ticket DB-03 — Introduce Database Migrations

**Priority:** High  
**Type:** Backend / Database  
**Branch:** `feature/database-migrations`

### Objective

Create a reliable way to apply and track database changes as PAYJAR grows.

### Tasks

- Review the current database setup.
- Select or retain a migration approach that fits the existing project.
- Create an initial migration for the budgeting schema.
- Add migration tracking.
- Document how to run migrations.
- Document how to handle failed migrations.
- Ensure migrations can run consistently across development and test environments.

### Acceptance Criteria

- [ ] Migrations can be applied to a fresh database.
- [ ] Applied migrations are tracked.
- [ ] Re-running migrations does not duplicate schema changes.
- [ ] Failed migrations are handled safely.
- [ ] Migration instructions are documented.
- [ ] Existing database data is not lost during schema changes.

**Deliverable:** Working migration setup.

---

## Ticket DB-04 — Implement Budget Data Repositories

**Priority:** Critical  
**Type:** Backend / Data Access  
**Branch:** `feature/budget-repositories`

### Objective

Create a dedicated data access layer for budgeting records.

### Tasks

Create repository functions for the approved entities.

Examples:

- Create and retrieve a budget.
- Retrieve a user's active budget.
- Create and retrieve budget periods.
- Create and retrieve jars.
- Save and retrieve jar allocations.
- Record and retrieve income.
- Record and retrieve expenses.
- Retrieve rollover records.
- Retrieve relevant audit history.

Keep SQL queries and database operations inside this layer.

### Suggested structure

```text
src/
├── budgeting/
│   ├── calculations.ts
│   ├── money.ts
│   ├── periods.ts
│   ├── rollover.ts
│   └── types.ts
│
├── repositories/
│   └── budgeting/
│       ├── budget.repository.ts
│       ├── period.repository.ts
│       ├── jar.repository.ts
│       ├── allocation.repository.ts
│       ├── income.repository.ts
│       ├── expense.repository.ts
│       └── rollover.repository.ts
```

Adapt this structure to the existing project conventions rather than forcing a new architecture.

### Acceptance Criteria

- [ ] Repository functions exist for the approved entities.
- [ ] SQL queries are kept out of calculation functions.
- [ ] Queries use parameterised values.
- [ ] Database errors are handled consistently.
- [ ] Repository tests cover normal and failure cases.
- [ ] Repositories do not contain budgeting business rules.

**Deliverable:** Tested budgeting repository layer.

---

## Ticket DB-05 — Implement Transaction-Safe Budget Persistence

**Priority:** Critical  
**Type:** Backend / Business Logic Integration  
**Branch:** `feature/budget-persistence`

### Objective

Connect the calculation engine to the database through a service layer.

### Tasks

- Create a budgeting service.
- Retrieve the required financial records.
- Pass validated data to the calculation engine.
- Save the resulting budget state.
- Use database transactions for related writes.
- Prevent partial updates when an operation fails.
- Enforce the MVP rule of one active budget per user.
- Handle concurrent updates safely.

### Important design rule

The calculation engine should remain independent of PostgreSQL.

The service layer coordinates the process:

1. Retrieve data.
2. Validate the operation.
3. Call the calculation functions.
4. Persist the results.
5. Commit the transaction.
6. Return the updated state.

### Acceptance Criteria

- [ ] The service layer uses the existing calculation functions.
- [ ] Calculation functions do not import database modules.
- [ ] Related writes run inside transactions.
- [ ] Failed operations roll back correctly.
- [ ] A user cannot accidentally create multiple active budgets.
- [ ] Concurrent updates cannot silently overwrite each other.
- [ ] Tests verify both successful and failed transactions.

**Deliverable:** Transaction-safe budgeting service.

---

## Ticket DB-06 — Implement Budget Period Closing and Rollover Persistence

**Priority:** High  
**Type:** Backend / Business Logic  
**Branch:** `feature/budget-period-rollover`

### Objective

Persist the results of closing a budget period and prepare the next period using the user's rollover settings.

### Tasks

- Retrieve the closing balances for each jar.
- Apply the configured rollover policy for each jar.
- Carry forward eligible balances.
- Release eligible unused balances to the general pool.
- Preserve negative balances as shortfalls where required.
- Save rollover records.
- Create or prepare the next budget period.
- Ensure the closing operation cannot be applied twice accidentally.
- Preserve the history of the closed period.

### Important rules

- Rollover is configured per jar.
- Standard jars default to releasing unused money to the general pool.
- Savings jars default to carrying unused money forward.
- Users can edit closed periods, but changes must be auditable.
- Overspending must not trigger automatic transfers between jars.

### Acceptance Criteria

- [ ] Rollover uses the approved calculation functions.
- [ ] Each jar follows its configured policy.
- [ ] Rollover results are persisted.
- [ ] Duplicate period closing is prevented.
- [ ] Negative balances are not silently erased.
- [ ] Closed-period edits create an audit record.
- [ ] The next period starts with the correct balances.

**Deliverable:** Persistent period closing and rollover workflow.

---

## Ticket DB-07 — Implement Audit Trail and Change History

**Priority:** High  
**Type:** Backend / Governance  
**Branch:** `feature/budget-audit-trail`

### Objective

Ensure important changes to a user's financial records can be traced.

### Tasks

Identify which actions require an audit record, including:

- Budget creation and configuration changes.
- Jar creation, editing, and deletion.
- Allocation changes.
- Income and expense corrections.
- Rollover changes.
- Period closing and reopening.
- Edits to closed periods.

For each audit event, determine whether to store:

- The user who made the change.
- The action performed.
- The affected entity and record ID.
- The previous value.
- The new value.
- The timestamp.
- The reason for the change, where applicable.

### Acceptance Criteria

- [ ] Important financial changes are recorded.
- [ ] Audit records identify the affected record.
- [ ] Previous and new values can be inspected.
- [ ] Audit history cannot be casually overwritten.
- [ ] Audit records are created in the same transaction as the change where appropriate.
- [ ] Tests verify audit record creation.

**Deliverable:** Auditable financial change history.

---

## Ticket DB-08 — Add Persistence and Integration Tests

**Priority:** Critical  
**Type:** Testing / Quality Assurance  
**Branch:** `feature/budget-persistence-tests`

### Objective

Verify that the calculation engine, service layer, repositories, and database work together correctly.

### Tasks

Test:

- Budget creation and retrieval.
- Active budget restrictions.
- Jar creation and allocation.
- Income and expense persistence.
- Transaction rollback.
- Concurrent updates.
- Period closing.
- Rollover behaviour.
- Closed-period edits.
- Audit history.
- Invalid foreign keys and database constraints.

Use the existing test setup where suitable. Review whether `pg-mem` can cover each scenario or whether some tests need a real PostgreSQL test database.

### Acceptance Criteria

- [ ] Repository tests pass.
- [ ] Service integration tests pass.
- [ ] Transaction rollback is verified.
- [ ] Financial values remain exact.
- [ ] Period and rollover edge cases are covered.
- [ ] Existing API tests still pass.
- [ ] No test relies on production data.

**Deliverable:** Reliable automated test suite.

---

## Ticket DB-09 — Update Technical Documentation

**Priority:** Medium  
**Type:** Documentation  
**Branch:** `docs/budget-persistence`

### Objective

Keep the technical documentation aligned with the implementation.

### Tasks

Update:

- `docs/TRD.md`
- `docs/IMPLEMENTATION-ROADMAP.md`
- `docs/PRD.md` where product behaviour needs clarification.

Document:

- Database entities and relationships.
- Migration commands.
- Repository responsibilities.
- Transaction handling.
- Money storage conventions.
- Period closing and rollover behaviour.
- Audit trail rules.
- Test setup.

### Acceptance Criteria

- [ ] Documentation reflects the actual implementation.
- [ ] Setup instructions work on a clean environment.
- [ ] No outdated budgeting rules remain unqualified.
- [ ] The implementation roadmap reflects completed and pending work.

**Deliverable:** Updated project documentation.

---

# 4. Recommended Implementation Order

The tickets should be completed in this order:

| Order | Ticket | Reason |
|---|---|---|
| 1 | DB-01: Domain Model | Agree on the data structure first |
| 2 | DB-02: Database Schema | Build tables from the approved model |
| 3 | DB-03: Migrations | Make schema changes repeatable |
| 4 | DB-04: Repositories | Create the data access layer |
| 5 | DB-05: Budget Persistence | Connect calculations to storage |
| 6 | DB-06: Period Closing & Rollover | Persist period transitions |
| 7 | DB-07: Audit Trail | Track financial changes |
| 8 | DB-08: Integration Tests | Verify the complete workflow |
| 9 | DB-09: Documentation | Keep project records current |

Some work can overlap, but do not build repositories against an unapproved schema.

# 5. Git Branch and Pull Request Workflow

Use the agreed branch structure:

- `main`: stable releases.
- `dev`: integration branch.
- `feature/*`: individual feature branches created from the latest `dev`.
- `fix/*`: normal bug fixes created from `dev`.
- `hotfix/*`: urgent production fixes created from `main`.

For each ticket:

1. Start from the latest `dev`.
2. Create a branch for the ticket.
3. Implement only the agreed scope.
4. Add or update tests.
5. Run the relevant test suite.
6. Review the changes.
7. Open a PR targeting `dev`.
8. Address review feedback.
9. Merge only after the checks pass.

Do not merge directly into `main`.

**Important:** The existing calculation-engine branch still needs its test execution and review. Complete that verification and integrate it into `dev` before building the next phase on top of it.

# 6. Definition of Done

A ticket is complete only when:

- [ ] Its stated scope is implemented.
- [ ] Acceptance criteria are met.
- [ ] Relevant tests pass.
- [ ] No existing functionality is broken.
- [ ] Errors and edge cases are handled.
- [ ] Code follows the existing project structure.
- [ ] Documentation is updated where needed.
- [ ] The PR has been reviewed and merged into `dev`.

# 7. Important Technical Decisions to Resolve Before Coding

Do not guess these details during implementation:

1. **Budget period structure:** Confirm how calendar-month and custom pay-cycle periods relate to one active budget.
2. **Financial record ownership:** Decide whether expenses and income belong directly to a budget period, a jar, or both.
3. **Historical snapshots:** Decide which balances and allocations must be stored as snapshots rather than recalculated from current records.
4. **Closed-period edits:** Define how edits trigger recalculation of affected periods and later rollover records.
5. **Concurrency:** Choose a safe approach for simultaneous updates, such as row locking or optimistic version checks.
6. **Audit design:** Define which changes require full before-and-after values.
7. **Migration tooling:** Confirm the migration approach against the existing package dependencies and project conventions.

These decisions should be documented before the related implementation begins.

---

## Expected Outcome

At the end of this phase, PAYJAR should have a reliable PostgreSQL persistence layer that supports its budgeting rules.

The calculation engine will remain the source of budgeting calculations. The database will store the inputs, records, configurations, and results needed to preserve the user's financial state over time.

The next major phase after this one will be the **Budgeting API**, which will expose these capabilities to the frontend through validated endpoints.