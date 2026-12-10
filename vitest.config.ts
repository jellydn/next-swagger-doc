import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  // A failed Stryker run can leave sandbox copies of the tests in .stryker-tmp.
  test: {
    globals: true,
    exclude: [...configDefaults.exclude, '.stryker-tmp/**'],
  },
});
