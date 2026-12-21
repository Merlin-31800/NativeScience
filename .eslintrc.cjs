/**
 * Repository baseline lint config.
 *
 * The project is TypeScript-first and currently relies on the compiler for
 * semantic checks. ESLint is wired as a parse/syntax gate here so the
 * `npm run lint` contract is reproducible without imposing a large stylistic
 * migration on existing code.
 */
module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  parserOptions: {
    ecmaVersion: 'latest',
    sourceType: 'module',
    ecmaFeatures: { jsx: true },
  },
  env: {
    es2022: true,
    node: true,
    browser: true,
  },
  ignorePatterns: [
    'node_modules/',
    'out/',
    'release/',
    'test-results/',
    'tests/.tmp/',
    'tests/lockproto/.tmp/',
    'tests/lockproto/.build/',
    'scratch/',
  ],
  plugins: ['@typescript-eslint', 'react-hooks'],
  rules: {},
}
