import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, 'research/**'],
    pool: 'forks',
    maxWorkers: 2,
    testTimeout: 15000,
  },
});
