import { delimiter, resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-teardown.ts'],
    // The runner's own event would make every spawned oak write Stage 2 files; tests set one.
    // The fixtures pin other versions, so a spawned oak runs itself (`handOff` in pinned.ts).
    // `bin/` first on PATH, so the PDF tests render with the pinned typst (`npm run fetch:typst`).
    env: {
      GITHUB_EVENT_NAME: '',
      GITHUB_EVENT_PATH: '',
      OAK_USE_RUNNING: '1',
      PATH: resolve(import.meta.dirname, 'bin') + delimiter + (process.env.PATH ?? ''),
    },
  },
});
