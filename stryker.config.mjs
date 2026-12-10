// Mutation testing: `pnpm test:mutation` (manual or nightly, not on every PR).

// pnpm's strict layout hides the runner from Stryker's plugin scan, so load
// it by resolved file URL. Keep the full URL: Stryker re-encodes a plain path,
// which breaks checkouts whose path contains a space.
const vitestRunner = import.meta.resolve('@stryker-mutator/vitest-runner');

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  plugins: [vitestRunner],
  // Tests call process.chdir(), which Vitest worker threads reject.
  vitest: { pool: 'forks' },
  // Start with the pure route logic; widen once these scores are healthy.
  mutate: ['src/route-path.ts', 'src/route-parser.ts'],
  // Stryker rewrites tsconfig extends/references with the TypeScript JS API,
  // which TypeScript 7 no longer ships. Our tsconfig has neither, so point at
  // a missing file to skip that step (keeps the sandbox, unlike inPlace).
  tsconfigFile: 'tsconfig.stryker-none.json',
  // Stryker skips .next folders when it copies the project; this tracked
  // fixture holds compiled routes that a test reads.
  ignorePatterns: ['!test/fixtures/.next'],
  reporters: ['clear-text', 'progress', 'html'],
  htmlReporter: { fileName: 'reports/mutation/index.html' },
  // Low starting bar: fail only on a large drop, then raise it over time.
  thresholds: { high: 80, low: 60, break: 50 },
};
