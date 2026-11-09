import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 120_000,
    env: {
      NODE_ENV: 'test',
      MONGODB_URI: 'mongodb://127.0.0.1:27017/leadscope-test',
      JWT_SECRET: 'test-secret-test-secret-test-secret-123456',
      CLIENT_ORIGIN: 'http://localhost:5173',
      ALLOW_REGISTRATION: 'true',
      STORAGE_DIR: 'storage/test',
    },
  },
});
