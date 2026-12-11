import { defineConfig } from 'vitest/config';

// Several tests run a real database and parse PDFs, which is slow when all files run at once.
export default defineConfig({ test: { testTimeout: 20_000 } });
