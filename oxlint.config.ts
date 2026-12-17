import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

// Group 5 rules stay off because they conflict with project conventions or hand-written UI:
// - @nkzw/no-instanceof: extension code relies on `instanceof Error` / DOM element checks.
// - eslint/no-console: background, scripts, and tests log deliberately via console.
// - unicorn/consistent-function-scoping: noisy for local helpers inside tests.
// - unicorn/prefer-dom-node-append: touches hand-written UI in sidepanel.js.
const keptOff = {
  '@nkzw/no-instanceof': 'off',
  'eslint/no-console': 'off',
  'unicorn/consistent-function-scoping': 'off',
  'unicorn/prefer-dom-node-append': 'off',
} as const;

export default defineConfig({
  extends: [cloudflare],
  env: { ...cloudflare.env, webextensions: true },
  ignorePatterns: [...cloudflare.ignorePatterns, 'tests/fixtures/**'],
  rules: {
    ...keptOff,
    // Braces only where a body spans lines: one-line guards stay readable without a formatter.
    'eslint/curly': ['error', 'multi-line'],
  },
  overrides: [
    {
      // Aligns with @cloudflare/oxlint-config's typeScriptTests override for fake-DOM/fake-Chrome
      // mocks in test files (while src/, sidepanel/, content/, scripts/, and tests/helpers/ stay strict),
      // and covers node:test awaiting test() itself (@types/node declares it with `export = test`).
      files: ['tests/**/*.test.js', 'tests/**/*.test.ts'],
      rules: {
        'typescript/no-floating-promises': 'off',
        'typescript/no-unsafe-type-assertion': 'off',
        'typescript/no-unsafe-call': 'off',
        'typescript/no-unsafe-return': 'off',
        'quality/no-chained-type-assertions': 'off',
      },
    },
    {
      // Plain JS/MJS files cannot parse `: unknown` parameter type annotations.
      files: ['**/*.js', '**/*.mjs'],
      rules: { 'typescript/use-unknown-in-catch-callback-variable': 'off' },
    },
  ],
});
