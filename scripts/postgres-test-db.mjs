#!/usr/bin/env node
/**
 * Cross-platform manager for the isolated, disposable Payjar PostgreSQL test database.
 *
 * Runs on Windows, macOS, and Linux using only Node.js and `pg`. It uses
 * Docker Compose or Podman Compose with `compose.test.yml` when a Compose
 * provider is installed, and falls back to direct `docker`/`podman` container
 * commands otherwise (with the same container name, volume, labels, and port).
 *
 * Safety rules:
 * - Only `payjar_test` on a local loopback host is ever accepted as a test URL.
 * - Only binds host port to 127.0.0.1 and verifies that binding after startup.
 * - Only stops or removes containers carrying BOTH disposable test labels.
 * - Never touches `payjar-postgres` or containers holding application data.
 * - Only removes the dedicated `payjar-test-pgdata` volume when no container still mounts it.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import pg from 'pg';

import {
  assertDedicatedDatabaseName,
  TEST_DATABASE_NAME,
  validateTestDatabaseUrl,
} from '../tests/integration/support/test-database-url.ts';

const { Pool } = pg;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMPOSE_FILE = path.join(ROOT, 'compose.test.yml');
const PROJECT_NAME = 'payjar-test';
const CONTAINER_NAME = 'payjar-postgres-test';
const VOLUME_NAME = 'payjar-test-pgdata';
const TEST_IMAGE = 'postgres:16-alpine';
const DB_USER = 'postgres';
const DB_PASSWORD = 'postgres';

const labelArgs = [
  '--label', 'com.payjar.component=postgres-test',
  '--label', 'com.payjar.disposable=true',
];

const getHostPort = () => {
  const raw = process.env.PAYJAR_TEST_DB_PORT ?? '55432';
  if (!/^\d+$/.test(raw)) {
    throw new Error(`PAYJAR_TEST_DB_PORT must be a numeric port, got "${raw}".`);
  }
  const port = Number(raw);
  if (port < 1 || port > 65535) {
    throw new Error(`PAYJAR_TEST_DB_PORT is out of range: ${port}.`);
  }
  return raw;
};

const getTestUrl = () =>
  validateTestDatabaseUrl(
    process.env.TEST_DATABASE_URL ??
      `postgresql://${DB_USER}:${DB_PASSWORD}@127.0.0.1:${getHostPort()}/${TEST_DATABASE_NAME}`,
  );

const redactUrl = (raw) => {
  const url = new URL(raw);
  if (url.password) url.password = '***';
  return url.toString();
};

const run = (args, { allowFailure = false, timeout = 120_000 } = {}) => {
  const result = spawnSync(args[0], args.slice(1), {
    cwd: ROOT,
    env: process.env,
    encoding: 'utf8',
    timeout,
    shell: false,
  });

  const status = typeof result.status === 'number' ? result.status : 1;
  if (!allowFailure && status !== 0) {
    const detail =
      (result.stderr || '').trim() ||
      (result.stdout || '').trim() ||
      result.error?.message ||
      `exit code ${status}`;
    throw new Error(`Command failed: ${args.join(' ')}\n${detail}`);
  }

  return {
    status,
    stdout: (result.stdout || '').trim(),
    stderr: (result.stderr || '').trim(),
  };
};

const detectRuntime = () => {
  const preferred = process.env.PAYJAR_CONTAINER_RUNTIME;
  const candidates = preferred
    ? [preferred]
    : ['docker', 'podman'];

  for (const name of candidates) {
    if (run([name, 'info'], { allowFailure: true, timeout: 20_000 }).status === 0) {
      return name;
    }
  }

  for (const name of candidates) {
    if (run([name, '--version'], { allowFailure: true, timeout: 10_000 }).status === 0) {
      console.warn(
        `Warning: ${name} CLI found, but its daemon/engine did not answer \`${name} info\`.`,
      );
      return name;
    }
  }

  throw new Error(
    'Neither a running Docker nor Podman engine was found. Install/start Docker Desktop or Podman Desktop and retry.',
  );
};

const detectCompose = (runtime) => {
  if (process.env.PAYJAR_COMPOSE_CMD) {
    const parts = process.env.PAYJAR_COMPOSE_CMD.trim().split(/\s+/);
    return { bin: parts[0], base: parts.slice(1), label: process.env.PAYJAR_COMPOSE_CMD };
  }

  const candidate = { bin: runtime, base: ['compose'] };
  const probe = run([runtime, 'compose', 'version'], {
    allowFailure: true,
    timeout: 20_000,
  });
  const output = `${probe.stdout}\n${probe.stderr}`;
  if (probe.status === 0 && !/looking up compose provider failed/i.test(output)) {
    return { ...candidate, label: `${runtime} compose` };
  }
  return null;
};

const composeCommand = (compose, args) =>
  run([
    compose.bin,
    ...compose.base,
    '-p', PROJECT_NAME,
    '-f', COMPOSE_FILE,
    ...args,
  ]);

const inspectContainer = (runtime) => {
  const result = run([runtime, 'inspect', CONTAINER_NAME], { allowFailure: true });
  if (result.status !== 0 || !result.stdout) return null;
  try {
    return JSON.parse(result.stdout)[0] ?? null;
  } catch {
    return null;
  }
};

const isDisposableTestContainer = (info) => {
  const labels = info?.Config?.Labels ?? {};
  return (
    labels['com.payjar.component'] === 'postgres-test' &&
    labels['com.payjar.disposable'] === 'true'
  );
};

const assertOwnedContainer = (info, action) => {
  if (!isDisposableTestContainer(info)) {
    throw new Error(
      `Refusing to ${action} container "${CONTAINER_NAME}" because it does not carry the Payjar disposable test labels. It may belong to development or another application. Remove or rename it manually only after verifying its contents.`,
    );
  }
};

const expectedPortBindings = () => [
  { HostIp: '127.0.0.1', HostPort: getHostPort() },
];

const hasExpectedPortBinding = (info) => {
  const bindings = info?.HostConfig?.PortBindings?.['5432/tcp'];
  if (!Array.isArray(bindings) || bindings.length !== 1) return false;
  return (
    bindings[0]?.HostIp === '127.0.0.1' &&
    bindings[0]?.HostPort === getHostPort()
  );
};

const verifyLiveLoopbackBinding = (runtime) => {
  const info = inspectContainer(runtime);
  if (!info) {
    throw new Error(`Container "${CONTAINER_NAME}" is not present after startup.`);
  }

  const bindings = info.NetworkSettings?.Ports?.['5432/tcp'];
  if (!Array.isArray(bindings) || bindings.length === 0) {
    throw new Error(
      `Container "${CONTAINER_NAME}" has no published 5432/tcp port binding. Expected 127.0.0.1:${getHostPort()}.`,
    );
  }

  const expectedPorts = new Set(expectedPortBindings().map(item => item.HostPort));
  for (const binding of bindings) {
    if (binding.HostIp !== '127.0.0.1' || !expectedPorts.has(binding.HostPort)) {
      throw new Error(
        `Unsafe port binding on "${CONTAINER_NAME}": ${binding.HostIp || 'all-interfaces'}:${binding.HostPort} -> 5432. Integration test PostgreSQL must only listen on loopback 127.0.0.1.`,
      );
    }
  }

  return bindings.map(item => `${item.HostIp}:${item.HostPort}`).join(', ');
};

const removeTestVolumeSafe = (runtime) => {
  const inspect = run([runtime, 'volume', 'inspect', VOLUME_NAME], {
    allowFailure: true,
  });
  if (inspect.status !== 0) return false;

  const users = run([runtime, 'ps', '-aq', '--filter', `volume=${VOLUME_NAME}`]);
  if (users.stdout.length > 0) {
    throw new Error(
      `Refusing to delete volume "${VOLUME_NAME}" because one or more containers still reference it (${users.stdout}). Remove only the disposable test container first.`,
    );
  }

  run([runtime, 'volume', 'rm', VOLUME_NAME]);
  return true;
};

const removeOwnedTestContainer = (runtime) => {
  const info = inspectContainer(runtime);
  if (!info) return false;
  assertOwnedContainer(info, 'remove');
  run([runtime, 'rm', '-f', CONTAINER_NAME]);
  return true;
};

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const waitForDatabaseReady = async (timeoutMs) => {
  const url = getTestUrl();
  const deadline = Date.now() + timeoutMs;
  const pool = new Pool({
    connectionString: url,
    max: 1,
    connectionTimeoutMillis: 2_000,
    idleTimeoutMillis: 1_000,
  });

  let lastError = 'unknown error';
  try {
    while (Date.now() < deadline) {
      try {
        const result = await pool.query(
          'SELECT current_database() AS database, pg_is_in_recovery() AS replica',
        );
        const row = result.rows[0];
        assertDedicatedDatabaseName(row?.database);
        if (row?.replica) {
          throw new Error('Server is in read-only recovery mode.');
        }
        return url;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }

      await sleep(500);
    }
  } finally {
    await pool.end().catch(() => {});
  }

  throw new Error(
    `PostgreSQL test database is not ready at ${redactUrl(url)} within ${timeoutMs}ms. Last error: ${lastError}\nStart the isolated test database first with: npm run test:db:up`,
  );
};

const assertNoAppDatabaseInTestContainer = async () => {
  const pool = new Pool({
    connectionString: getTestUrl(),
    max: 1,
    connectionTimeoutMillis: 5_000,
  });
  try {
    const result = await pool.query(
      "SELECT datname FROM pg_database WHERE datname = 'payjar'",
    );
    if (result.rowCount !== 0) {
      throw new Error(
        'Isolation violation: disposable test container unexpectedly contains an application database named "payjar".',
      );
    }
  } finally {
    await pool.end().catch(() => {});
  }
};

const up = async () => {
  const runtime = detectRuntime();
  const port = getHostPort();
  let existing = inspectContainer(runtime);
  if (existing) assertOwnedContainer(existing, 'start');

  const recreateNeeded =
    existing !== null &&
    (!hasExpectedPortBinding(existing) ||
      !Array.isArray(existing.Config?.Env) ||
      !existing.Config.Env.includes(`POSTGRES_DB=${TEST_DATABASE_NAME}`) ||
      !String(existing.Config?.Image ?? '').includes('postgres:16'));

  if (recreateNeeded) {
    console.log('Existing disposable test container configuration differs; recreating it.');
    removeOwnedTestContainer(runtime);
    existing = null;
  }

  const compose = detectCompose(runtime);
  if (compose) {
    console.log(`Starting isolated test database with ${compose.label}...`);
    composeCommand(compose, ['up', '-d']);
  } else if (!existing) {
    console.log(
      `No ${runtime} compose provider found; using ${runtime} CLI directly with compose.test.yml-equivalent settings.`,
    );
    run([
      runtime, 'volume', 'create',
      '--label', 'com.payjar.component=postgres-test',
      '--label', 'com.payjar.disposable=true',
      VOLUME_NAME,
    ]);
    run([
      runtime, 'run', '-d',
      '--name', CONTAINER_NAME,
      ...labelArgs,
      '-e', `POSTGRES_USER=${DB_USER}`,
      '-e', `POSTGRES_PASSWORD=${DB_PASSWORD}`,
      '-e', `POSTGRES_DB=${TEST_DATABASE_NAME}`,
      '-p', `127.0.0.1:${port}:5432`,
      '--health-cmd', `pg_isready -h 127.0.0.1 -U ${DB_USER} -d ${TEST_DATABASE_NAME}`,
      '--health-interval', '2s',
      '--health-timeout', '5s',
      '--health-retries', '30',
      '--health-start-period', '5s',
      '-v', `${VOLUME_NAME}:/var/lib/postgresql/data`,
      TEST_IMAGE,
    ]);
  } else if (existing.State?.Status !== 'running') {
    console.log(`Starting existing container ${CONTAINER_NAME}...`);
    run([runtime, 'start', CONTAINER_NAME]);
  } else {
    console.log(`Container ${CONTAINER_NAME} is already running; verifying readiness...`);
  }

  const url = await waitForDatabaseReady(60_000);
  run([
    runtime, 'exec', CONTAINER_NAME,
    'pg_isready', '-h', '127.0.0.1', '-U', DB_USER, '-d', TEST_DATABASE_NAME,
  ]);
  const boundTo = verifyLiveLoopbackBinding(runtime);
  await assertNoAppDatabaseInTestContainer();

  console.log('');
  console.log('Isolated PostgreSQL test database is ready.');
  console.log(`  Container:    ${CONTAINER_NAME} (${TEST_IMAGE})`);
  console.log(`  Bound on:     ${boundTo} (loopback only)`);
  console.log(`  Database:     ${TEST_DATABASE_NAME} (no application database in this container)`);
  console.log(`  Test URL:     ${redactUrl(url)}`);
  console.log('  Run tests:    npm run test:integration  |  npm run test:all');
};

const ready = async () => {
  const timeoutMs = Number(process.env.TEST_DB_READY_TIMEOUT_MS ?? 15_000);
  const url = await waitForDatabaseReady(
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15_000,
  );
  console.log(`PostgreSQL test database is ready (${redactUrl(url)}).`);
};

const status = async () => {
  const runtime = detectRuntime();
  const info = inspectContainer(runtime);
  if (info) {
    const labels = info.Config?.Labels ?? {};
    console.log(`Container ${CONTAINER_NAME}:`);
    console.log(`  State:       ${info.State?.Status ?? 'unknown'} (health: ${info.State?.Health?.Status ?? 'n/a'})`);
    console.log(`  Image:       ${info.Config?.Image ?? 'unknown'}`);
    console.log(`  Test labels: ${isDisposableTestContainer(info) ? 'verified disposable test container' : `UNVERIFIED (${JSON.stringify(labels)})`}`);
  } else {
    console.log(`Managed container ${CONTAINER_NAME} is not present (an external Compose project or local server may still provide payjar_test).`);
  }

  try {
    const url = await waitForDatabaseReady(3_000);
    if (info) verifyLiveLoopbackBinding(runtime);
    console.log(`Database readiness: READY (${redactUrl(url)})`);
  } catch (error) {
    console.log(`Database readiness: NOT READY (${error.message})`);
    process.exitCode = 1;
  }
};

const reset = async () => {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to reset test database when NODE_ENV=production.');
  }

  const url = await waitForDatabaseReady(15_000);
  const pool = new Pool({
    connectionString: url,
    max: 1,
    connectionTimeoutMillis: 5_000,
  });

  try {
    await pool.query('BEGIN');
    const current = await pool.query('SELECT current_database() AS database');
    assertDedicatedDatabaseName(current.rows[0]?.database);
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await pool.query('COMMIT');
  } catch (error) {
    await pool.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await pool.end().catch(() => {});
  }

  console.log(
    `Reset test database payjar_test (recreated empty public schema at ${redactUrl(url)}).`,
  );
  console.log('Migrations are applied automatically on the next integration test run.');
};

const stop = async () => {
  const runtime = detectRuntime();
  const info = inspectContainer(runtime);
  if (!info) {
    console.log(`Container "${CONTAINER_NAME}" is not present; nothing to stop.`);
    return;
  }

  assertOwnedContainer(info, 'stop');
  run([runtime, 'stop', CONTAINER_NAME]);
  console.log(
    `Stopped ${CONTAINER_NAME}. Container and test volume ${VOLUME_NAME} were kept (use "npm run test:db:down" to remove them).`,
  );
};

const down = async () => {
  const runtime = detectRuntime();
  const info = inspectContainer(runtime);
  if (info) {
    assertOwnedContainer(info, 'remove');
  }

  const compose = detectCompose(runtime);
  const composeManaged =
    info &&
    info.Config?.Labels?.['com.docker.compose.project'] === PROJECT_NAME &&
    compose;

  if (composeManaged) {
    composeCommand(compose, ['down', '-v']);
  }
  // Also cleans up CLI-fallback containers or anything Compose did not claim.
  const removedContainer = removeOwnedTestContainer(runtime);
  const removedVolume = removeTestVolumeSafe(runtime);
  run([runtime, 'network', 'rm', `${PROJECT_NAME}_default`], {
    allowFailure: true,
  });

  if (inspectContainer(runtime)) {
    throw new Error(`Container "${CONTAINER_NAME}" is still present after removal.`);
  }

  if (composeManaged) {
    console.log(
      `Removed disposable test resources via ${compose.label} down -v (project ${PROJECT_NAME}, container ${CONTAINER_NAME}, volume ${VOLUME_NAME}). Development containers and volumes were not touched.`,
    );
  } else if (removedContainer || removedVolume) {
    const parts = [
      removedContainer ? CONTAINER_NAME : null,
      removedVolume ? `volume ${VOLUME_NAME}` : null,
    ].filter(Boolean).join(', ');
    console.log(
      `Removed disposable test resources (${parts}). Development containers and volumes were not touched.`,
    );
  } else {
    console.log(
      'No disposable test resources found to remove. Development containers and volumes were not touched.',
    );
  }
};

const main = async () => {
  const action = process.argv[2];
  switch (action) {
    case 'up':
      await up();
      break;
    case 'recreate':
      await down();
      await up();
      break;
    case 'ready':
      await ready();
      break;
    case 'status':
      await status();
      break;
    case 'reset':
      await reset();
      break;
    case 'stop':
      await stop();
      break;
    case 'down':
      await down();
      break;
    default:
      throw new Error(
        `Unknown action "${action ?? ''}". Use: up | recreate | ready | status | reset | stop | down`,
      );
  }
};

main().catch(error => {
  console.error(`postgres-test-db: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
