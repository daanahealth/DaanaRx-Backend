/** @type {import('jest').Config} */
// Root jest config: runs the jest-style suites under tests/ and each
// service's src/**/*.test.ts. The node:test suites that live in
// services/*/src/**/__tests__/ are NOT jest tests and are excluded here (run
// them with `node --require ts-node/register --test <file>` as documented in
// each file's header).
module.exports = {
  rootDir: __dirname,
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/**/*.test.ts', '<rootDir>/services/*/src/**/*.test.ts'],
  testPathIgnorePatterns: ['/node_modules/', '/__tests__/', '/dist/', '/dist-consolidated/'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  transform: {
    '^.+\\.ts$': [
      'ts-jest',
      {
        tsconfig: {
          isolatedModules: true,
          target: 'ES2020',
          module: 'commonjs',
          esModuleInterop: true,
          strict: true,
          skipLibCheck: true,
          resolveJsonModule: true,
          types: ['node', 'jest'],
        },
      },
    ],
  },
};
