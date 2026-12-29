import { describe, expect, test } from '@jest/globals';

import {
  assertDedicatedDatabaseName,
  validateTestDatabaseUrl,
} from './integration/support/test-database-url.js';

describe('integration database safety guard', () => {
  test.each([
    'postgresql://user:pass@127.0.0.1:55432/payjar_test',
    'postgres://user:pass@localhost:5432/payjar_test',
    'postgresql://user:pass@[::1]:5432/payjar_test',
    'postgresql://postgres:postgres@127.0.0.1/payjar_test',
  ])('accepts a dedicated local test database: %s', url => {
    expect(validateTestDatabaseUrl(url)).toBe(url);
  });

  test.each([
    'not-a-url',
    'https://localhost/payjar_test',
    'postgresql://user:pass@localhost:5432/payjar',
    'postgresql://user:pass@localhost:5432/postgres',
    'postgresql://user:pass@database.example:5432/payjar_test',
    'postgresql://user:pass@0.0.0.0:5432/payjar_test',
    'postgresql://user:pass@localhost:5432/PAYJAR_TEST',
    'postgresql://user:pass@localhost:5432/payjar_test/',
    'postgresql://user:pass@127.0.0.1.evil.example:5432/payjar_test',
    'postgresql://user:pass@127.0.0.1@evil.example:5432/payjar_test',
    'postgresql://user:pass@localhost:5432/%70ayjar_test',
    'postgresql://user:pass@localhost:5432/payjar_test?dbname=payjar',
    'postgresql://user:pass@localhost:5432/payjar_test?host=database.example',
    'postgresql://user:pass@localhost:5432/payjar_test?options=-csearch_path%3Dpublic',
    'postgresql://user:pass@localhost:5432/payjar_test#payjar',
  ])('rejects unsafe test database URLs: %s', url => {
    expect(() => validateTestDatabaseUrl(url)).toThrow(
      /payjar_test|PostgreSQL URL/,
    );
  });

  test('accepts only the exact payjar_test database name on live connections', () => {
    expect(() => assertDedicatedDatabaseName('payjar_test')).not.toThrow();

    for (const name of [
      'payjar',
      'postgres',
      'Payjar_test',
      'payjar_test ',
      '',
      undefined,
      null,
    ]) {
      expect(() => assertDedicatedDatabaseName(name)).toThrow(
        'Refusing destructive tests outside payjar_test.',
      );
    }
  });
});
