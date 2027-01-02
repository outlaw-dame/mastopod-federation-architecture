import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['interop/at-move/*.live.test.ts'], testTimeout: 60_000, hookTimeout: 60_000 },
});
