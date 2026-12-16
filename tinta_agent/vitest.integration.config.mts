import { defineConfig } from 'vitest/config';

// Needs Docker, see integration/agent-with-home-assistant.it.ts.
export default defineConfig({
  test: {
    include: ['integration/**/*.it.ts'],
    testTimeout: 180_000,
    hookTimeout: 600_000,
  },
});
