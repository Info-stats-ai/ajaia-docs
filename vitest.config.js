import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    root: '.',
    include: ['tests/**/*.test.js'],
    environment: 'node',
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
