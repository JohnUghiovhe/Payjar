# PAYJAR-003 Test and Coverage Baseline

This document records the executed portable test baseline for PAYJAR-003, the root causes of observed failures, pg-mem boundaries, and the coverage regression policy.

## 1. Baseline provenance and environment

- Starting commit: `5da2925` (merge of PAYJAR-002, PR #10, into `dev`).
- Branch: `fix/PAYJAR-003-test-baseline`.
- Runtime for measurements: Node.js `v24.22.3`, npm `11.19.1` (satisfies `package.json` engines).
- Host timezone during initial default and coverage measurements: `Africa/Lagos` (UTC+1). Cross-timezone runs are listed below.
- Default Jest entry point: `npm test` (`jest.config.js`, `ts-jest` ESM mode, `tests/tsconfig.json`, `--runInBand`).
- Coverage entry point: `npm run test:coverage`.

## 2. Portable suite inventory and PostgreSQL exclusion

| Area | Test file | Test cases |
|---|---|---:|
| Money handling | `tests/budgeting/money.test.ts` | 4 |
| Budget calculations | `tests/budgeting/calculations.test.ts` | 10 |
| Planning periods | `tests/budgeting/periods.test.ts` | 4 |
| Rollover rules | `tests/budgeting/rollover.test.ts` | 5 |
| Database schema | `tests/database-schema.test.ts` | 7 |
| Migration runner | `tests/migrations.test.ts` | 4 |
| Repository layer | `tests/repositories/budgeting.test.ts` | 10 |
| Budgeting service | `tests/services/budgeting.service.test.ts` | 12 |
| Legacy wallet APIs | `tests/api.test.ts` | 6 |
| Database safety guard | `tests/test-database-url.test.ts` | 9 |
| **Total** | **10 suites** | **71** |

All 10 portable files are executed. There are no `.skip`, `.todo`, or `.only` tests, and no tests or assertions were removed to obtain a pass.

The real-PostgreSQL suite is `tests/integration/budgeting.postgres.test.ts`:

- `jest.config.js` restricts `roots` to `<rootDir>/tests` and sets `testPathIgnorePatterns: ['/tests/integration/']`.
- `jest.integration.config.js` is a separate entry point with `roots: ['<rootDir>/tests/integration']` and a 60-second timeout.
- `jest --listTests` returned 10 portable files for the default config and 1 file (`budgeting.postgres.test.ts`) for the integration config, with **0 overlap**.
- Running with `DATABASE_URL` and `TEST_DATABASE_URL` pointed at unreachable `postgresql://...:1/...` still passes all 10 portable suites. No portable test calls `createDatabasePool`, `pg.Pool` against a socket, or `tests/integration/support/postgres.ts`.
- The real-PostgreSQL suite was **not** run in this baseline: it requires a provisioned local PostgreSQL server and intentionally drops/recreates `public` in `payjar_test`. Run it separately with `./scripts/postgres-test-db.ps1 up` followed by `npm run test:integration`.

## 3. Initial unmodified execution record

Command: `npm test` on `5da2925` before PAYJAR-003 edits.

| Metric | Result |
|---|---|
| Test suites discovered / executed | 10 / 10 |
| Passing test suites | 10 |
| Failing test suites | 0 |
| Passing tests | 71 |
| Failing tests | 0 |
| Skipped / pending / todo tests | 0 |
| Snapshots | 0 passed, 0 failed (0 total) |
| Jest reported execution time | **32.32 s** |
| Exit code | 0 |

Compilation, configuration, module-resolution, and runtime errors in the default run:

- TypeScript / `ts-jest` compilation errors: **0**. `npx tsc -p tests/tsconfig.json --noEmit`, `npm run typecheck`, and `npm run build` also pass.
- Jest configuration errors: **0**.
- ESM resolution errors: **0**. `extensionsToTreatAsEsm: ['.ts']`, `useESM: true`, and mapping `^(\.{1,2}/.*)\.js$` to `$1` already handle NodeNext `.js` imports under Jest.
- Runtime errors: **0**. Node emits `ExperimentalWarning: VM Modules is an experimental feature`, which is expected for Jest's ESM VM mode and is not a test or runtime failure.

Because the unmodified default run had no failures, existing expectations were retained and verified rather than rewritten.

## 4. Failure classification and disposition

| Root-cause category | Default baseline failures | Extended / hygiene findings and disposition |
|---|---:|---|
| Jest or TypeScript configuration | 0 | Existing config is valid. Added only explicit coverage reporters, output directory, and measured baseline thresholds. |
| ESM module resolution | 0 | Existing VM Modules invocation and `.js` mapper work; no resolution changes needed. |
| Incorrect test setup or fixtures | 0 | Five pg-mem suites did not close their pools; now all created pools are tracked and closed with `pool.end()` in `afterEach`. Reset the budgeting service test's module-level `idempotencyCounter` in `beforeEach`. Replaced portable SQL fixture `now()` timestamps with fixed `2026-11-10T12:00:00.000Z`. Temp migration directories and checked-out clients were already released in `finally`. |
| Database mocking limitations | 0 | Extended cross-timezone run (`TZ=America/New_York`, seed `8675309`) found **3 failures across 2 suites**: two repository date assertions and one service re-close date check. pg-mem represents `DATE` as a JavaScript `Date` at UTC midnight (`00:00:00.000Z`), whereas `node-postgres` parses PostgreSQL `DATE` at local midnight. `toLocalDate` assumed local midnight and read the previous day for negative UTC offsets (for example `2026-10-01` became `2026-09-30`). Fixed `toLocalDate` in `src/repositories/budgeting/repository.ts` to handle both encodings, and added assertions for UTC-midnight and local-midnight `Date` inputs without changing any expected date. Remaining pg-mem limits are documented in section 5. |
| Actual implementation defects | 0 calculation/rollover defects | `toLocalDate` made a driver-specific assumption that broke with pg-mem UTC-midnight values outside UTC+ timezones; fixed and verified against both pg-mem and real `pg-types` `DATE` (OID 1082) parsing. Non-blocking domain/spec follow-ups are listed in section 6 and were not changed in this QA PR. |
| Outdated test expectations | 0 | No expected results were changed. One repository test gained assertions for the pg-mem `Date` representation; total test cases remain **71**. |

The transaction rollback test double in `BudgetingService` tests now stores its backup snapshot per checked-out client instead of in a single pool-wide slot, preventing cross-connection snapshot interference.

## 5. Reliability verification and pg-mem boundaries

### 5.1 Reliability checks executed

| Check | Result |
|---|---|
| Every portable test file run alone in a fresh Jest process | **10/10 suites, 71/71 tests passed**, 0 skipped (40.57 s summed process wall time; individual suite wall times 1.81–9.93 s) |
| Default suite after stabilization (`npm test` with unreachable DB URLs) | **10/10 suites, 71/71 tests passed**; Jest reported **19.362 s** on a warm `ts-jest` cache (**27.201 s** cold-cache run). `npm run test:coverage` also passes: **12.697 s** warm / **28.113 s** cold (coverage adds ~1–9 s of instrumentation) |
| Open-handle detection (`--detectOpenHandles --runInBand`, no forced exit) | Passed 10/10 suites in 23.077 s; Jest exited normally with no open-handle warning |
| Shuffled order seeds `12345` and `2026` (`Africa/Lagos`) | Passed 10/10 suites, 71/71 tests |
| Shuffled order seed `8675309` (`America/New_York`, UTC-4) | Passed 10/10 suites, 71/71 tests after the `toLocalDate` fix (31.10 s); failed 3 tests before the fix |
| `TZ=UTC` default run | Passed 10/10 suites, 71/71 tests (30.52 s) |
| Shuffled order seed `4242` (`Asia/Kolkata`, UTC+5:30, unreachable DB URLs) | Passed 10/10 suites, 71/71 tests (19.40 s) |
| Shuffled order seed `99` (`Pacific/Kiritimati`, UTC+14, unreachable DB URLs) | Passed 10/10 suites, 71/71 tests (19.35 s) |
| Real `pg-types` OID 1082 parser vs pg-mem UTC-midnight contract | 6 timezones (`UTC`, `Africa/Lagos`, `Asia/Kolkata`, `America/New_York`, `Pacific/Kiritimati`, `Pacific/Niue`) × 5 calendar dates, both representations returned the exact input `YYYY-MM-DD` |
| Source and test TypeScript checks, build | `npm run typecheck`, `npx tsc -p tests/tsconfig.json --noEmit`, and `npm run build` pass |

Date and monetary determinism:

- `BudgetingService` tests inject a fixed clock: `2026-11-10T12:00:00.000Z`. Service date rules receive explicit `YYYY-MM-DD` values or derive local dates from that clock and the budget's IANA timezone.
- Period helpers validate calendar dates and use UTC fields for calendar arithmetic; all portable SQL fixture timestamps are now fixed values. Remaining `now()` calls in SQL fixtures are only in `tests/integration/`, which is not part of the portable suite.
- Budgeting money uses integer kobo (`bigint`); money, calculation, and rollover tests use exact `bigint` expectations. No expected amount was relaxed.
- Generated audit `randomUUID()` values are asserted by content membership/fields rather than exact random strings.

### 5.2 Known pg-mem mocking limitations (not hidden)

1. **PostgreSQL-only constraints and locks:** pg-mem runs with `postgresFeatures: false`. Exclusion constraints (`budget_periods_no_overlap`), advisory locks, partial unique indexes on composite-FK parent tables after updates, and PostgreSQL append-only audit triggers are exercised in the real-PostgreSQL integration suite. The database safety guard itself is unit-tested portably and rejects non-local or non-`payjar_test` URLs.
2. **Rollover partial indexes in pg-mem:** both budgeting repository and service pg-mem helpers drop four partial rollover indexes because pg-mem otherwise omits matching rows. Their comments now point explicitly to `test:integration` for real index enforcement. Portable tests do not claim to prove those partial indexes.
3. **Transaction rollback emulation:** pg-mem parses `BEGIN`/`ROLLBACK` but does not undo writes. Service rollback tests wrap pools with `db.backup()` / `restore()` snapshots and inject deterministic statement failures; this tests that the service calls `ROLLBACK` and leaves no logical partial state, but is not a substitute for PostgreSQL transaction semantics.
4. **Migration rollback test:** the failing fixture uses invalid SQL, so parsing fails before partial writes; it proves error wrapping, tracking-row behavior, client release, and retry after fixing SQL. In pg-mem it does not independently prove undo of prior writes from the same failed migration; real PostgreSQL rollback belongs to `test:integration`.
5. **Constraint rejection specificity:** schema tests use `.rejects.toBeTruthy()` for rejected raw SQL in pg-mem. They were left intact rather than weakened or rewritten around pg-mem error formatting; PostgreSQL SQLSTATE/constraint-specific assertions already use `expectDatabaseError` in the integration support code.
6. **Schema vs service immutability:** `accepts close-time records after the period is closed` verifies raw schema constraints and therefore accepts a raw `jar_allocations` insert. Closed-period write immutability is a service lifecycle rule (domain model D4 and §6.5), enforced by `BudgetingService` and asserted with HTTP 409 `AppError` responses in `BudgetingService` tests. A comment in the schema test now states this boundary.

## 6. Money, calculation, period, and rollover consistency; domain handoffs

### 6.1 Agreed behavior verified by the passing baseline

The passing tests agree with the approved database domain model, `Implementation guide.md` DB-06 rules, and existing implementation:

- **Money:** decimal naira strings convert exactly to kobo without binary floats; malformed, negative, and over-precise strings fail; large values beyond `Number.MAX_SAFE_INTEGER` sum exactly; formatting handles negative kobo (`docs/DATABASE-DOMAIN-MODEL.md` §§3.1, 8).
- **Flexible pool and safe-to-spend:** received income counts and expected income does not; negative pool becomes a non-negative shortfall; daily guidance uses calendar days including weekends and distributes indivisible kobo exactly (`src/budgeting/calculations.ts`; domain model §§10.1, 10.4). The service inputs match §10.1: general-pool plus standard-jar net expenses, protected savings allocations, unpaid planned commitments, and standard-jar opening carry-forwards.
- **Draft allocation funding:** draft over-allocation reports an unfunded warning rather than throwing (domain model §10.2, which explicitly permits draft over-allocation with a warning). Activation/service policy remains separate.
- **Jar balances:** overspending produces a negative balance/shortfall and does not trigger transfers between jars (domain model §10.3 and DB-06).
- **Rollover:** savings jars default to `carry_forward`; standard jars default to `release_to_general_pool`; negative balances under release policy stay as jar shortfalls and release `0n` (domain model §§6.4, 10.5; `Implementation guide.md` DB-06 "Important rules"; `src/budgeting/rollover.ts`).
- **Closed periods and history:** reopening is audited; re-closing appends revision 2 summaries and rollover records and supersedes prior revisions; closed-period financial writes are rejected by the service until reopen.

### 6.2 Non-blocking domain/spec divergences deferred to upcoming domain tickets

None of these caused a baseline test failure. Fixing them would change product/domain behavior or expand scope, so PAYJAR-003 does not alter their implementation or expected results.

The repository and GitHub Issues do not currently record `PAYJAR-*` ticket numbers for the upcoming domain correctness tasks below. Each finding links to its canonical roadmap/domain work package so the owning upcoming ticket can be referenced without inventing an ID.

| Finding | Canonical spec / code references | Owning upcoming domain work package |
|---|---|---|
| `users.week_starts_on` is persisted (`0–6`, default Monday) but weekly guidance always groups Monday–Sunday through `getMondayWeekStart`. Also, PRD §10.3 describes a Monday/Sunday choice while the schema/domain model allows `0–6`. | [Domain model §6.1](./DATABASE-DOMAIN-MODEL.md#61-users), [PRD §10.3](./PRD.md#103-periods-and-time), `src/budgeting/periods.ts` (`getMondayWeekStart`), `src/budgeting/calculations.ts` (`deriveWeeklyGuidance`), `src/services/budgeting.service.ts` (line ~1431) | [Roadmap Phase 1, engineering order item 4: "Planning period and timezone rules"](./IMPLEMENTATION-ROADMAP.md#engineering-order). First confirm the allowed setting values (Monday/Sunday vs 0–6), then wire profile settings into weekly guidance and add domain tests. |
| PRD default rollover text says unused funds remain in the period pool and mentions "no rollover" / custom rules, while approved domain model and DB-06 specify standard → release to pool, savings → carry forward. Existing tests follow the latter. | [PRD §7.5](./PRD.md#75-budgets-and-jars), [Domain model §6.4](./DATABASE-DOMAIN-MODEL.md#64-jars) and [§10.5](./DATABASE-DOMAIN-MODEL.md#105-rollover), `Implementation guide.md` DB-06, `src/budgeting/rollover.ts` | Product/domain rule reconciliation under [Roadmap Phase 1 item 6: "Budget, category and virtual jar logic"](./IMPLEMENTATION-ROADMAP.md#engineering-order) before changing rollover policies. Current implementation matches the approved domain model, so code/expectations are unchanged here. |
| PRD §7.5 says "Do not allow allocations to silently exceed" available amount while domain model §10.2 explicitly allows draft over-allocation with a warning. `calculateAllocationFunding` implements warning-only draft behavior. | [PRD §7.5](./PRD.md#75-budgets-and-jars), [Domain model §10.2](./DATABASE-DOMAIN-MODEL.md#102-allocation-funding), `src/budgeting/calculations.ts` | [Roadmap Phase 1 item 7: "Safe-to-spend domain service and test suite"](./IMPLEMENTATION-ROADMAP.md#engineering-order) — confirm activation-time enforcement and wording alignment; draft calculation behavior already follows the approved domain model. |
| Legacy wallet module uses `Number` / `toFixed(2)` for wallet money. It is isolated from budgeting and explicitly excluded from Stage 1 planning logic. | `src/service.ts` (`roundMoney`, webhook balance updates), [Domain model §3.1](./DATABASE-DOMAIN-MODEL.md#31-existing-tables), [Domain model §3.2](./DATABASE-DOMAIN-MODEL.md#32-integration-decision), [Delivery practices](./IMPLEMENTATION-ROADMAP.md#delivery-practices) | Any future real-money wallet reactivation/migration domain ticket under [Domain model decision D8](./DATABASE-DOMAIN-MODEL.md#4-resolved-design-decisions). Out of Stage 1 scope; never reuse wallet money math in budgeting. |

## 7. Coverage measurement and baseline

### 7.1 Initial measured baseline (before PAYJAR-003 edits)

Measured on `5da2925` with `node --experimental-vm-modules node_modules/jest/bin/jest.js --runInBand --coverage` (Jest reported **38.169 s**, 10/10 suites and 71/71 tests passing):

| Metric | Covered / total | Percentage |
|---|---:|---:|
| Statements | 1095 / 1274 | **85.94%** |
| Branches | 452 / 634 | **71.29%** |
| Functions | 237 / 250 | **94.80%** |
| Lines | 1049 / 1222 | **85.84%** |

### 7.2 Stabilized PAYJAR-003 baseline (post-fix)

Measured with `npm run test:coverage`. Identical percentages were measured under `TZ=UTC`, `TZ=America/New_York`, and the default host timezone.

| Metric | Initial covered / total | Stabilized covered / total | Stabilized percentage | Change (percentage points) |
|---|---:|---:|---:|---:|
| Statements | 1095 / 1274 (85.94%) | 1096 / 1275 | **85.96%** | +0.02 |
| Branches | 452 / 634 (71.29%) | 454 / 636 | **71.38%** | +0.09 |
| Functions | 237 / 250 (94.80%) | 237 / 250 | **94.80%** | 0.00 |
| Lines | 1049 / 1222 (85.84%) | 1050 / 1223 | **85.85%** | +0.01 |

Coverage scope is `src/**/*.ts`, excluding `src/server.ts` (the process entry point that starts listening at import time; it was excluded in the pre-change config). Type-only modules emit no runtime statements and do not appear in the Istanbul summary.

Reports generated by `npm run test:coverage` in `coverage/` (gitignored):

- `coverage/index.html` and HTML source reports (`html` reporter).
- `coverage/lcov.info` and lcov report (`lcov` reporter).
- `coverage/coverage-summary.json` (`json-summary` reporter) and `coverage/coverage-final.json` (`json` reporter).
- Terminal tables and summary showing **statements, branches, functions, and lines** (`text` and `text-summary` reporters).

Financial module baseline (post-stabilization):

| Module / group | Statements | Branches | Functions | Lines |
|---|---:|---:|---:|---:|
| `src/budgeting/` (pure calculation engine) | 98.07% | 86.48% | 100% | 97.93% |
| `src/budgeting/money.ts` | 100% | 88.88% | 100% | 100% |
| `src/budgeting/calculations.ts` | 100% | 88.23% | 100% | 100% |
| `src/budgeting/periods.ts` | 93.10% | 71.42% | 100% | 93.10% |
| `src/budgeting/rollover.ts` | 100% | 100% | 100% | 100% |
| `src/repositories/budgeting/` | 96.81% | 85.47% | 100% | 97.42% |
| `src/services/budgeting.service.ts` | 84.21% | 69.76% | 95% | 84.33% |

### 7.3 No-unjustified-regression policy

1. **Enforced global floors come from measurement, not a 90% rule.** `jest.config.js` `coverageThreshold.global` is set to the stabilized measured baseline: statements `85.96`, branches `71.38`, functions `94.8`, and lines `85.85`. Dropping any global metric below its baseline fails `npm run test:coverage`.
2. **Ratchet upward, do not lower to get green.** PRs that measurably improve coverage should raise the corresponding global threshold(s) to the new measured values. Lowering a threshold is allowed only with an explicit, reviewed justification in the PR (for example, an Istanbul/TypeScript instrumentation change demonstrated not to remove behavioral assertions). Never lower a threshold, delete/skip a test, add `istanbul ignore` comments, or widen `collectCoverageFrom` exclusions merely to pass CI.
3. **Protect financial modules in review.** In addition to global floors, reviewers compare changed financial modules with the table above. A drop in statement, branch, function, or line coverage on money, calculation, period, rollover, or budgeting service logic requires a linked domain-ticket justification and new tests for new behavior in the same PR.
4. **Stronger domain targets belong to domain tickets.** The [TRD quality gates](./TRD.md#quality-gates) set a **95% or higher core domain calculation coverage target** and an **80% or higher overall backend working target**. Today overall statement, line, and function coverage exceed 80%, while overall branch coverage is **71.38%**; therefore this PR does not claim an 80% all-metrics gate or impose a blanket project-wide 90% threshold. Domain tickets below introduce scoped, enforceable module thresholds:
   - **Money value object and amount parsing** ([Roadmap Phase 1 item 3](./IMPLEMENTATION-ROADMAP.md#engineering-order)): cover the `money.ts` branch gap at the decimal scaling expression (its trailing `|| '0'` fallback after `.padEnd(2, '0')` is unreachable and can be removed cleanly), then enforce 100% branch coverage for `money.ts` while keeping positive-amount policy at the agreed boundary.
   - **Planning period and timezone rules** ([Roadmap Phase 1 item 4](./IMPLEMENTATION-ROADMAP.md#engineering-order)): add explicit tests for non-`YYYY-MM-DD` format (line 7) and non-integer day offsets (line 29), plus timezone/week-start cases, then raise `periods.ts` line and branch thresholds.
   - **Safe-to-spend domain service and test suite** ([Roadmap Phase 1 item 7](./IMPLEMENTATION-ROADMAP.md#engineering-order)): cover pre-start/completed shortfall branches in `calculations.ts` (lines 135 and 145), budgeting service branch gaps, and rollover edge cases, progressing toward the TRD's 95% core-domain target with module-scoped gates introduced in that ticket.

## 8. Acceptance checklist mapping

- [x] All 10 existing portable test suites executed (71 tests).
- [x] Every observed failure has an identified root cause (default: 0 failures; cross-timezone verification exposed 3 pg-mem `DATE` representation failures, fixed without changing expected dates).
- [x] All baseline tests pass at phase closure.
- [x] No tests removed, skipped (`.skip`/`.todo`), marked `.only`, or weakened; no expected amounts changed.
- [x] `npm test` passes without a real PostgreSQL instance (also verified with unreachable `DATABASE_URL` and `TEST_DATABASE_URL`).
- [x] `npm run test:coverage` generates HTML, lcov, JSON summary/detail, and terminal reports and passes baseline gates.
- [x] Money, calculation, and rollover behavior remains consistent with the approved domain model and DB-06 rules; spec divergences are documented for their domain owners.
- [x] Test results and coverage measurements are included in the PR description (and preserved here).
