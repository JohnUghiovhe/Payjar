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
    url.pathname !== '/payjar_test' ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'Integration tests require a local PostgreSQL database named payjar_test, without URL query overrides.',
    );
  }
  return connectionString;
};
