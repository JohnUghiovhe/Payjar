import { describe, expect, test } from '@jest/globals';
import { validateTestDatabaseUrl } from './integration/support/test-database-url.js';

describe('integration database safety guard', () => {
  test.each([
    'postgresql://user:pass@127.0.0.1:55432/payjar_test',
    'postgres://user:pass@localhost:5432/payjar_test',
    'postgresql://user:pass@[::1]:5432/payjar_test',
  ])('accepts a dedicated local test database: %s', url => {
    expect(validateTestDatabaseUrl(url)).toBe(url);
  });

  test.each([
    'not-a-url',
    'https://localhost/payjar_test',
    'postgresql://user:pass@localhost:5432/payjar',
    'postgresql://user:pass@database.example:5432/payjar_test',
    'postgresql://user:pass@localhost:5432/payjar_test?dbname=payjar',
    'postgresql://user:pass@localhost:5432/payjar_test?host=database.example',
  ])('rejects unsafe test database URLs: %s', url => {
    expect(() => validateTestDatabaseUrl(url)).toThrow();
  });
});
