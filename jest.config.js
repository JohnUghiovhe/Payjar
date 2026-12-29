/** @type {import('jest').Config} */
export default {
  testEnvironment: 'node',
  roots: ['<rootDir>/tests'],
  testMatch: ['**/*.test.ts'],
  // Real-PostgreSQL suites have their own config and need a running database.
  testPathIgnorePatterns: ['/tests/integration/'],
  extensionsToTreatAsEsm: ['.ts'],
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      { useESM: true, tsconfig: '<rootDir>/tests/tsconfig.json' },
    ],
  },
  // Source files import each other with NodeNext-style ".js" extensions,
  // so map those back to the extensionless module for Jest's resolver.
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  collectCoverageFrom: ['src/**/*.ts', '!src/server.ts'],
  coverageDirectory: '<rootDir>/coverage',
  coverageReporters: ['text', 'text-summary', 'html', 'lcov', 'json', 'json-summary'],
  // Measured stabilized PAYJAR-003 baseline; domain tickets raise module targets.
  coverageThreshold: {
    global: {
      statements: 85.96,
      branches: 71.38,
      functions: 94.8,
      lines: 85.85,
    },
  },
};
