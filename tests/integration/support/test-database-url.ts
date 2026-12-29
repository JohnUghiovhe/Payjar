export const TEST_DATABASE_NAME = 'payjar_test';

/**
 * Integration tests intentionally drop and recreate the public schema.
 * Never accept a production or shared remote database as a test target.
 */
export const validateTestDatabaseUrl = (connectionString: string): string => {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error('TEST_DATABASE_URL must be a valid PostgreSQL URL.');
  }

  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.pathname !== `/${TEST_DATABASE_NAME}` ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'Integration tests require a local PostgreSQL database named payjar_test, without URL query overrides.',
    );
  }
  return connectionString;
};

/**
 * Second line of defence checked on a live connection itself. Even when a URL
 * passes validation, destructive helpers refuse to run unless the server
 * confirms it connected to `payjar_test`.
 */
export const assertDedicatedDatabaseName = (
  databaseName: unknown,
): void => {
  if (databaseName !== TEST_DATABASE_NAME) {
    throw new Error('Refusing destructive tests outside payjar_test.');
  }
};
